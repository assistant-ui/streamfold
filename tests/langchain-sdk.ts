import type { ChatModelStreamEvent } from "@langchain/core/language_models/event";
import { AIMessageChunk } from "@langchain/core/messages";
import { readStructured } from "streamfold";
import { langchain, langchainStreamEvents } from "streamfold/langchain";

const chunk = new AIMessageChunk({
  content: "",
  tool_call_chunks: [{ id: "paris", args: '{"city":"Paris"}' }],
});
langchain().pushAll(chunk);
readStructured([chunk], { integration: langchain });

// One chat model's content-block events, as `model.streamEvents(input)` and
// each LangGraph v3 `run.messages` handle yield them.
declare const modelEvents: AsyncIterable<ChatModelStreamEvent>;
declare const modelEvent: ChatModelStreamEvent;
langchainStreamEvents().pushAll(modelEvent);
readStructured(modelEvents, { integration: langchainStreamEvents });
// @ts-expect-error Message chunks are not stream events.
langchainStreamEvents().pushAll(chunk);
