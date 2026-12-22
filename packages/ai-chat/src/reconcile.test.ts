import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { projectDurableRunToUIMessage, type UIMessage } from "./index";

const pending: ToolResultMessage = {
  role: "toolResult",
  toolName: "render",
  toolCallId: "render-1",
  isError: false,
  timestamp: 0,
  content: [{ type: "text", text: "pending" }],
};
const original: EntryRecord = {
  id: 1 as EntryRecord["id"],
  kind: ToolResultEntry.kind,
  conversationId: 1 as EntryRecord["conversationId"],
  model: [pending],
};
function reconcile(id: number, result: ToolResultMessage): EntryRecord {
  return {
    id: id as EntryRecord["id"],
    conversationId: original.conversationId,
    kind: "app.tool-reconcile",
    edits: [{ action: "replace", target: original.id, messages: [result] }],
  };
}
function project(entries: EntryRecord[]) {
  const base: UIMessage = { id: "reply", role: "assistant", parts: [] };
  return projectDurableRunToUIMessage(base, entries, 0, undefined).message
    .parts;
}

describe("reconciled tool results", () => {
  it("shows the last replacement once without replaying stale diagnostics", () => {
    const parts = project([
      { ...original, data: { diagnostics: [{ code: "interrupted" }] } },
      reconcile(2, { ...pending, details: "retry" }),
      reconcile(3, {
        ...pending,
        isError: true,
        content: [{ type: "text", text: "job expired" }],
      }),
    ]);
    assert.deepEqual(parts, [
      {
        type: "dynamic-tool",
        toolName: "render",
        toolCallId: "render-1",
        input: {},
        state: "output-error",
        errorText: "job expired",
      },
    ]);
  });

  it("ignores unrelated context edits and results for another call", () => {
    const edit = reconcile(2, { ...pending, details: "private" });
    assert.deepEqual(
      project([
        original,
        { ...edit, kind: "other" },
        reconcile(3, {
          ...pending,
          toolCallId: "render-2",
          details: "other job",
        }),
      ]),
      project([original]),
    );
  });
});
