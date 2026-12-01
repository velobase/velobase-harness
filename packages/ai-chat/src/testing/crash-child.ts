import { Pool } from "pg";
import { z } from "zod";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { defineChatTool, openPostgresStorage, runDurableChat } from "../index";
import { chatOptions, modelFixture } from "./recovery-fixture";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const { model, faux } = modelFixture();
const mode = process.argv[2];
const schema = z
  .string()
  .regex(/^chat_recovery_[a-f0-9]+$/)
  .parse(process.argv[3]);
const sessionId = z.string().uuid().parse(process.argv[4]);
const waitForKill = async () => {
  process.send?.("ready");
  // Keep the child alive even if the provider has no sockets open.
  setInterval(() => undefined, 1000);
  return new Promise<never>(() => undefined);
};
faux.setResponses(
  mode === "tool"
    ? [
        fauxAssistantMessage([fauxToolCall("effect", {}, { id: "effect-1" })], {
          stopReason: "toolUse",
        }),
      ]
    : [waitForKill],
);
await runDurableChat({
  ...chatOptions(model),
  storage: await openPostgresStorage(pool, { schema, sessionId }),
  tools: {
    effect: defineChatTool({
      description: "A once-only effect",
      inputSchema: z.object({}),
      execute: async () => {
        // Separate host ledger commit, deliberately before Pi sees the result.
        await pool.query(
          `INSERT INTO "${schema}".receipts (id, result) VALUES ($1, $2)`,
          [sessionId, { receipt: "CONFIRMED" }],
        );
        return waitForKill();
      },
    }),
  },
  toolPolicies: { effect: "unsafe" },
});
