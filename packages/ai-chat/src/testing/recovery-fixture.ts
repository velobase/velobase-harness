import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { PiChatModel, UIMessage } from "../index";

export function modelFixture() {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "recovery-test", maxTokens: 16000 }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const model: PiChatModel = {
    provider: "faux",
    modelId: "recovery-test",
    modelRef: { provider: "faux", modelId: "recovery-test" },
    models,
  };
  return { model, faux };
}

export function chatOptions(model: PiChatModel) {
  const messages: UIMessage[] = [
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "CURRENT_REQUEST" }],
    },
    { id: "assistant-1", role: "assistant", parts: [] },
  ];
  return {
    model,
    messages,
    system: "Answer the user",
    requestId: "request-1",
    assistantMessageId: "assistant-1",
  };
}
