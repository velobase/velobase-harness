import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { Pool } from "pg";
import { z } from "zod";
import { defineChatTool, openPostgresStorage, runDurableChat } from "./index";
import { chatOptions, modelFixture } from "./testing/recovery-fixture";

describe("chat dispatch guards", () => {
  it("should not execute a tool after a fatal host response hook", async () => {
    const { model, faux } = modelFixture();
    let executions = 0;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("effect", {})], {
        stopReason: "toolUse",
      }),
    ]);
    await assert.rejects(
      runDurableChat({
        ...chatOptions(model),
        storage: new MemoryStorage(),
        tools: {
          effect: defineChatTool({
            description: "Effect",
            inputSchema: z.object({}),
            execute: () => {
              executions++;
              return "done";
            },
          }),
        },
        onStepFinish: () => {
          throw new Error("HOST_FAILED");
        },
      }),
      /HOST_FAILED/,
    );
    assert.equal(executions, 0);
    assert.equal(faux.state.callCount, 1);
  });
  it("should reject a failed step gate before invoking the provider", async () => {
    const { model, faux } = modelFixture();
    faux.setResponses([fauxAssistantMessage("must not run")]);
    await assert.rejects(
      runDurableChat({
        ...chatOptions(model),
        storage: new MemoryStorage(),
        onStepStart: () => {
          throw new Error("LEASE_LOST");
        },
      }),
      /LEASE_LOST/,
    );
    assert.equal(faux.state.callCount, 0);
  });

  it("should include the answer when storage returns one entry per page", async () => {
    const { model, faux } = modelFixture();
    faux.setResponses([fauxAssistantMessage("answer after the user entry")]);
    const storage = new MemoryStorage();
    const scan = storage.scanEntries.bind(storage);
    storage.scanEntries = (query, limit, cursor) =>
      scan(query, Math.min(limit, 1), cursor);
    const result = await runDurableChat({ ...chatOptions(model), storage });
    assert.deepEqual(result.message.parts, [
      { type: "text", text: "answer after the user entry" },
    ]);
  });

  it("should pass the output token limit to the provider", async () => {
    const { model, faux } = modelFixture();
    let maxTokens: number | undefined;
    faux.setResponses([
      (_context, options) => {
        maxTokens = options?.maxTokens;
        return fauxAssistantMessage("ok");
      },
    ]);
    await runDurableChat({
      ...chatOptions(model),
      storage: new MemoryStorage(),
      maxOutputTokens: 123,
    });
    assert.equal(maxTokens, 123);
  });
});

describe(
  "PostgreSQL chat crash recovery",
  { skip: !process.env.DATABASE_URL, timeout: 30000 },
  () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const schema = `chat_recovery_${randomUUID().replaceAll("-", "")}`;
    const open = (sessionId: string) =>
      openPostgresStorage(pool, { schema, sessionId });
    before(async () => {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(
        `CREATE TABLE "${schema}".receipts (id text PRIMARY KEY, result jsonb)`,
      );
      await pool.query(
        `CREATE TABLE "${schema}".leases (id text PRIMARY KEY, epoch int, status text, lease_until timestamptz)`,
      );
    });
    after(async () => {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    });

    async function crash(mode: "model" | "tool", sessionId: string) {
      const child = fork(
        new URL("./testing/crash-child.ts", import.meta.url),
        [mode, schema, sessionId],
        {
          execArgv: ["--import", "tsx"],
          env: process.env,
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      try {
        const [message] = await once(child, "message", {
          signal: AbortSignal.timeout(10000),
        });
        assert.equal(message, "ready");
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exit = once(child, "exit");
          child.kill("SIGKILL");
          await exit;
        }
      }
    }

    it("should recover a model request interrupted by SIGKILL", async () => {
      const sessionId = randomUUID();
      await crash("model", sessionId);
      const { model, faux } = modelFixture();
      faux.setResponses([fauxAssistantMessage("recovered")]);
      const result = await runDurableChat({
        ...chatOptions(model),
        storage: await open(sessionId),
      });
      assert.equal(result.finishReason, "stop");
      assert.equal(faux.state.callCount, 1);
      assert.deepEqual(result.message.parts, [
        { type: "text", text: "recovered" },
      ]);
    });

    for (const recovery of ["confirmed", "unknown", "conflict"] as const) {
      it(`should reconcile an interrupted unsafe tool with ${recovery} host outcome`, async () => {
        const sessionId = randomUUID();
        await crash("tool", sessionId);
        const { model, faux } = modelFixture();
        let transcript = "";
        let effects = 0;
        faux.setResponses([
          (context) => {
            transcript = JSON.stringify(context);
            return fauxAssistantMessage("recovered");
          },
        ]);
        const options = chatOptions(model);
        if (recovery !== "unknown") {
          const receipt = await pool.query<{ result: { receipt: string } }>(
            `SELECT result FROM "${schema}".receipts WHERE id = $1`,
            [sessionId],
          );
          options.messages.at(-1)!.parts = [
            {
              type: "dynamic-tool",
              toolName: "effect",
              toolCallId: "effect-1",
              input: recovery === "conflict" ? { changed: true } : {},
              state: "output-available",
              output: receipt.rows[0]!.result,
            },
          ];
        }
        const run = runDurableChat({
          ...options,
          storage: await open(sessionId),
          tools: {
            effect: defineChatTool({
              description: "A once-only effect",
              inputSchema: z.object({}),
              execute: () => {
                effects++;
                return { receipt: "DUPLICATE" };
              },
            }),
          },
          toolPolicies: { effect: "unsafe" },
        });
        if (recovery === "conflict") {
          await assert.rejects(run, /TOOL_IDENTITY_CONFLICT/);
          assert.equal(faux.state.callCount, 0);
        } else {
          const result = await run;
          assert.equal(result.finishReason, "stop");
          assert.match(
            transcript,
            recovery === "confirmed" ? /CONFIRMED/ : /interrupted/,
          );
          if (recovery === "confirmed")
            assert.doesNotMatch(transcript, /may have partially run/);
        }
        assert.equal(effects, 0);
      });
    }

    it("should resume the most recent request beyond the first history page", async () => {
      const sessionId = randomUUID();
      const { model, faux } = modelFixture();
      faux.setResponses([fauxAssistantMessage("current answer")]);
      const options = chatOptions(model);
      for (let i = 0; i < 501; i++) {
        options.messages.unshift(
          {
            id: `user-${i + 2}`,
            role: "user",
            parts: [{ type: "text", text: "old question" }],
          },
          {
            id: `assistant-${i + 2}`,
            role: "assistant",
            parts: [{ type: "text", text: "old answer" }],
          },
        );
      }
      const first = await runDurableChat({
        ...options,
        storage: await open(sessionId),
      });
      assert.deepEqual(first.message.parts, [
        { type: "text", text: "current answer" },
      ]);
      const resumed = await runDurableChat({
        ...options,
        storage: await open(sessionId),
      });
      assert.deepEqual(resumed.message.parts, first.message.parts);
      assert.equal(faux.state.callCount, 1);
    });

    it("should admit the current input once after history import succeeds but admission fails", async () => {
      const sessionId = randomUUID();
      const { model, faux } = modelFixture();
      let transcript = "";
      faux.setResponses([
        (context) => {
          transcript = JSON.stringify(context);
          return fauxAssistantMessage("answer");
        },
      ]);
      const options = chatOptions(model);
      options.messages.unshift(
        {
          id: "old-user",
          role: "user",
          parts: [{ type: "text", text: "OLD_REQUEST" }],
        },
        {
          id: "old-answer",
          role: "assistant",
          parts: [{ type: "text", text: "old answer" }],
        },
      );
      const storage = await open(sessionId);
      const commit: Storage["commit"] = (batches, receive) => {
        if (
          batches.some((batch) =>
            batch.some(
              (write) =>
                write.type === "entry" &&
                JSON.stringify(write).includes("CURRENT_REQUEST"),
            ),
          )
        )
          throw new Error("admission interrupted");
        return storage.commit(batches, receive);
      };
      const interrupted = new Proxy(storage, {
        get(target, key) {
          if (key === "commit") return commit;
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assert.rejects(
        runDurableChat({ ...options, storage: interrupted }),
        /admission interrupted/,
      );
      const result = await runDurableChat({
        ...options,
        storage: await open(sessionId),
      });
      assert.equal(result.finishReason, "stop");
      assert.equal(transcript.match(/CURRENT_REQUEST/g)?.length, 1);
      assert.equal(transcript.match(/OLD_REQUEST/g)?.length, 1);
      await runDurableChat({ ...options, storage: await open(sessionId) });
      assert.equal(faux.state.callCount, 1);
    });

    it("should fence the old worker's late model result after another epoch takes over", async () => {
      const sessionId = randomUUID();
      await pool.query(
        `INSERT INTO "${schema}".leases VALUES ($1, 1, 'RUNNING', clock_timestamp() + interval '1 hour')`,
        [sessionId],
      );
      const openWorker = (epoch: number) =>
        openPostgresStorage(pool, {
          schema,
          sessionId,
          fence: async (client) => {
            const result = await client.query(
              `SELECT id FROM "${schema}".leases WHERE id=$1 AND epoch=$2 AND status='RUNNING' AND lease_until>clock_timestamp() FOR UPDATE`,
              [sessionId, epoch],
            );
            if (!result.rowCount) throw new Error("LEASE_LOST");
          },
        });
      const old = modelFixture();
      let ready!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const delayed = new Promise<void>((resolve) => {
        release = resolve;
      });
      old.faux.setResponses([
        async () => {
          ready();
          await delayed;
          return fauxAssistantMessage("STALE_RESULT");
        },
      ]);
      const oldStorage = await openWorker(1);
      const oldRun = runDurableChat({
        ...chatOptions(old.model),
        storage: oldStorage,
      });
      const rejected = assert.rejects(oldRun, /LEASE_LOST/);
      try {
        await entered;
        await pool.query(`UPDATE "${schema}".leases SET epoch=2 WHERE id=$1`, [
          sessionId,
        ]);
        const current = modelFixture();
        current.faux.setResponses([fauxAssistantMessage("NEW_RESULT")]);
        const result = await runDurableChat({
          ...chatOptions(current.model),
          storage: await openWorker(2),
        });
        assert.equal(result.finishReason, "stop");
        release();
        await rejected;
        const records = await pool.query(
          `SELECT record FROM "${schema}".entries WHERE session_id=$1`,
          [sessionId],
        );
        assert.match(JSON.stringify(records.rows), /NEW_RESULT/);
        assert.doesNotMatch(JSON.stringify(records.rows), /STALE_RESULT/);
        const fresh = await openWorker(2);
        await pool.query(
          `UPDATE "${schema}".leases SET lease_until=clock_timestamp() - interval '1 second' WHERE id=$1`,
          [sessionId],
        );
        await assert.rejects(
          fresh.commit([[]], () => undefined),
          /LEASE_LOST/,
        );
        await fresh.close(BACKGROUND_CONTEXT);
        await assert.rejects(openWorker(2), /LEASE_LOST/);
        await pool.query(
          `UPDATE "${schema}".leases SET status='SUCCEEDED', lease_until=clock_timestamp() + interval '1 hour' WHERE id=$1`,
          [sessionId],
        );
        await assert.rejects(openWorker(2), /LEASE_LOST/);
      } finally {
        release();
        await rejected;
      }
    });
  },
);
