import OpenAI from "openai";
import type {
  ResponseMcpCallArgumentsDeltaEvent,
  ResponseMcpCallArgumentsDoneEvent,
  ResponseOutputItem,
  ResponseOutputItemDoneEvent,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { readStructured } from "streamfold";
import { openAI, openAIChatCompletions, type OpenAiResponsesToolEvent } from "streamfold/openai";
import { readToolInputs } from "../examples/openai-chat-completions.mjs";

const client = new OpenAI({ apiKey: "typecheck-only" });
const events = await client.responses.create({
  model: "fixture",
  input: "Weather in Paris?",
  stream: true,
});
readStructured(events, { integration: openAI });
const stream = openAI();
for await (const event of events) stream.pushAll(event);

declare const event: ResponseStreamEvent;
stream.push(event);

// Remote MCP events match the members the adapter reads, not only the catch-all.
type ToolEvent<Type extends string> = Extract<OpenAiResponsesToolEvent, { readonly type: Type }>;
declare const mcpDelta: ResponseMcpCallArgumentsDeltaEvent;
declare const mcpDone: ResponseMcpCallArgumentsDoneEvent;
declare const mcpItemDone: ResponseOutputItemDoneEvent & { item: ResponseOutputItem.McpCall };
const mcpEvents: [
  ToolEvent<"response.mcp_call_arguments.delta">,
  ToolEvent<"response.mcp_call_arguments.done">,
  ToolEvent<"response.output_item.done">,
] = [mcpDelta, mcpDone, mcpItemDone];
for (const mcpEvent of mcpEvents) stream.pushAll(mcpEvent);
stream.pushAll({
  type: "response.future_event",
  metadata: { source: "provider" },
});

const chunks = await client.chat.completions.create({
  model: "fixture",
  messages: [{ role: "user", content: "Weather?" }],
  stream: true,
});
readStructured(chunks, { integration: openAIChatCompletions });
readToolInputs(chunks);
const chat = openAIChatCompletions();
for await (const chunk of chunks) chat.pushAll(chunk);
