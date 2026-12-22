import assert from "node:assert/strict";
import { it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { runDurableChat, type UIMessagePart } from "./index";
import { modelFixture, chatOptions } from "./testing/recovery-fixture";

async function importTurn(parts: UIMessagePart[]) {
  const { model, faux } = modelFixture();
  let transcript = "";
  faux.setResponses([
    ({ messages }) => {
      transcript = JSON.stringify(messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  const options = chatOptions(model);
  options.messages.unshift(
    {
      id: "previous",
      role: "user",
      parts: [{ type: "text", text: "previous question" }],
    },
    { id: "reply", role: "assistant", parts },
  );
  await runDurableChat({ ...options, storage: new MemoryStorage() });
  assert.match(transcript, /CURRENT_REQUEST/);
  return transcript;
}

it("omits an interrupted tool call when importing an earlier assistant turn", async () => {
  const transcript = await importTurn([
    { type: "text", text: "earlier reply" },
    {
      type: "dynamic-tool",
      toolName: "read",
      toolCallId: "unfinished",
      input: { draft: true },
      state: "input-streaming",
    },
    {
      type: "tool-write",
      toolCallId: "unanswered",
      input: {},
      state: "input-available",
    },
    {
      type: "dynamic-tool",
      toolName: "read",
      toolCallId: "finished",
      state: "output-available",
      output: "report ready",
    },
  ]);
  assert.doesNotMatch(transcript, /unfinished/);
  // A call with complete arguments may already have run. Preserve the
  // missing-result signal for that call instead of silently dropping it.
  assert.match(transcript, /unanswered/);
  assert.equal(transcript.match(/missing_result/g)?.length, 1);
  assert.match(transcript, /earlier reply/);
  assert.match(transcript, /report ready/);
  assert.equal(transcript.match(/"finished"/g)?.length, 2);
});

it("keeps a failed tool call paired with its error", async () => {
  const transcript = await importTurn([
    {
      type: "tool-read",
      toolCallId: "failed",
      state: "output-error",
      errorText: "job expired",
    },
  ]);
  assert.match(transcript, /job expired/);
  assert.equal(transcript.match(/"failed"/g)?.length, 2);
});

it("pairs static tool outputs that omit their optional state", async () => {
  const transcript = await importTurn([
    { type: "tool-read", toolCallId: "lookup", input: {}, output: false },
  ]);
  assert.match(transcript, /"details":false/);
  assert.doesNotMatch(transcript, /missing_result/);
});
