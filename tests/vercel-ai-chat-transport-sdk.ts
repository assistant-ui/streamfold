import { DefaultChatTransport, readUIMessageStream, type UIMessage } from "ai";
import { readStructured } from "streamfold";
import { vercelAI } from "streamfold/vercel-ai";
import { readToolInputs } from "../examples/vercel-ai-chat-transport.mjs";

const transport = new DefaultChatTransport({ api: "https://example.com/api/chat" });
const controller = new AbortController();
const messages: UIMessage[] = [
  { id: "msg_1", role: "user", parts: [{ type: "text", text: "What's the weather in Paris?" }] },
];

for await (const update of readToolInputs(
  transport,
  { chatId: "chat_1", messageId: undefined, trigger: "submit-message", messages },
  { signal: controller.signal },
)) {
  const call: [string, string] = [update.type, update.id];
  void call;
}

const chunks = await transport.sendMessages({
  chatId: "chat_1",
  messageId: undefined,
  trigger: "submit-message",
  messages,
  abortSignal: controller.signal,
});
readStructured(chunks, { integration: vercelAI });
const resumed = await transport.reconnectToStream({ chatId: "chat_1" });
if (resumed) readStructured(resumed, { integration: vercelAI });
// @ts-expect-error readUIMessageStream yields whole messages, not UI message chunks.
readStructured(readUIMessageStream({ stream: chunks }), { integration: vercelAI });
readToolInputs(transport, {
  chatId: "chat_1",
  messageId: undefined,
  trigger: "submit-message",
  messages,
  // @ts-expect-error Pass the signal in the options; the example sends it with the request.
  abortSignal: controller.signal,
});
