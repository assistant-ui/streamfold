import { Mistral } from "@mistralai/mistralai";
import { readStructured } from "streamfold";
import {
  createStructuredStream as createChatStream,
  mistralChat,
  mistralConversations,
} from "streamfold/mistral";
import type { MistralConversationEvent } from "streamfold/mistral";
import { readToolInputs as readChatInputs } from "../examples/mistral-chat.mjs";
import { readToolInputs as readConversationInputs } from "../examples/mistral-conversations.mjs";
import { readToolInputs } from "../examples/mistral.mjs";

const client = new Mistral({ apiKey: "typecheck-only" });
const controller = new AbortController();
const source = await client.responses.create(
  { model: "test-model", input: "Weather?", stream: true },
  { signal: controller.signal },
);
for await (const update of readToolInputs(source, { signal: controller.signal })) {
  const id: string = update.id;
  void id;
}

const chat = await client.chat.stream(
  {
    model: "test-model",
    messages: [{ role: "user", content: "Weather?" }],
  },
  { signal: controller.signal },
);
readStructured(chat, { integration: mistralChat });
readChatInputs(chat);
const adapter = createChatStream();
for await (const event of chat) adapter.pushAll(event);
// @ts-expect-error The Responses API yields a different frame type.
readStructured(source, { integration: mistralChat });

const started = await client.beta.conversations.startStream(
  { inputs: "Weather?", model: "test-model" },
  { signal: controller.signal },
);
for await (const update of readStructured(started, {
  integration: mistralConversations,
  signal: controller.signal,
})) {
  const id: string = update.id;
  void id;
}
const appended = await client.beta.conversations.appendStream({
  conversationId: "conv",
  conversationAppendStreamRequest: { inputs: "And tomorrow?" },
});
readConversationInputs(appended, { signal: controller.signal });
const restarted = await client.beta.conversations.restartStream({
  conversationId: "conv",
  conversationRestartStreamRequest: { inputs: "Again?", fromEntryId: "entry" },
});
const conversation = mistralConversations();
for await (const frame of restarted) {
  const event: MistralConversationEvent = frame;
  conversation.pushAll(event);
}
conversation.finish();
// @ts-expect-error Conversations frames have no chat `choices`.
readStructured(started, { integration: mistralChat });
// @ts-expect-error Chat frames have no Conversations event `type`.
readStructured(chat, { integration: mistralConversations });
