import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { chatOptions, modelFixture } from "./testing/recovery-fixture";
import {
  runDurableChat,
  uiMessageToPiUserInput,
  type UIMessage,
} from "./index";

const attachment = {
  type: "file",
  mediaType: "image/png",
  url: "https://images.example.test/example.png",
} as const;
const message: UIMessage = {
  id: "question",
  role: "user",
  parts: [{ type: "text", text: "Describe these" }, attachment, attachment],
};

describe("chat input cancellation", () => {
  it("should reject an already canceled message before loading any image", async (t) => {
    const fetchImage = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response("image"),
    );
    const reason = new Error("lease lost");
    await assert.rejects(
      uiMessageToPiUserInput(message, AbortSignal.abort(reason)),
      (error) => error === reason,
    );
    assert.equal(fetchImage.mock.callCount(), 0);
  });

  it("should stop reading attachments if cancellation interrupts the body", async (t) => {
    const controller = new AbortController();
    const reason = new Error("worker stopped");
    const fetchImage = t.mock.method(globalThis, "fetch", async () => {
      const response = new Response("image");
      t.mock.method(response, "arrayBuffer", async () => {
        controller.abort(reason);
        throw new Error("body was interrupted");
      });
      return response;
    });
    await assert.rejects(
      uiMessageToPiUserInput(message, controller.signal),
      (error) => error === reason,
    );
    assert.equal(fetchImage.mock.callCount(), 1);
  });

  it("should keep text and later images after an ordinary download failure", async (t) => {
    const fetchImage = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response("ok"),
    );
    fetchImage.mock.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    assert.deepEqual(
      await uiMessageToPiUserInput(message, new AbortController().signal),
      [
        { type: "text", text: "Describe these" },
        { type: "image", mimeType: "image/png", data: "b2s=" },
      ],
    );
  });
});

it("should preserve the lease error before opening a durable session", async () => {
  const { model, faux } = modelFixture();
  const reason = new Error("lease expired");
  await assert.rejects(
    runDurableChat({
      ...chatOptions(model),
      storage: new MemoryStorage(),
      abortSignal: AbortSignal.abort(reason),
    }),
    (error) => error === reason,
  );
  assert.equal(faux.state.callCount, 0);
});
