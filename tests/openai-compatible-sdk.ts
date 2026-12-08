import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import { createStructuredStream, readStructured } from "streamfold";
import { openAIChatCompletions, type OpenAiChatCompletionsEvent } from "streamfold/openai";

// OpenAI-compatible servers send `null` for fields OpenAI omits, or omit the
// tool index. API.md lists how the adapter reads each shape; INTEGRATIONS.md
// names the servers.
const compatibleChunks = [
  // Gemini's OpenAI-compatible endpoint: a whole call with no index.
  { choices: [{ index: 0, delta: { tool_calls: [{ id: "0", type: "function", function: { name: "weather", arguments: "{}" } }] } }] },
  // Fireworks: no index, and `id: null` on continuations.
  { choices: [{ index: 0, delta: { tool_calls: [{ id: "call_1", function: { name: "weather", arguments: "{" } }] } }] },
  { choices: [{ index: 0, delta: { tool_calls: [{ id: null, function: { arguments: "}" } }] } }] },
  // Cerebras: `index: null`, with `delta.tool_calls: null` on text chunks.
  { choices: [{ index: 0, delta: { content: null, tool_calls: null } }] },
  { choices: [{ index: 0, delta: { tool_calls: [{ index: null, id: null, type: "function", function: { name: null, arguments: "{}" } }] } }] },
  // SGLang: `id: null` and `name: null` continuations.
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: null, function: { name: null, arguments: "{}" } }] } }] },
  // LM Studio: `id: null` and `type: null` continuations.
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: null, type: null, function: { arguments: "{}" } }] } }] },
  // Qwen-Omni: `arguments: null` on the first chunk.
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_2", type: "function", function: { name: "weather", arguments: null } }] } }] },
  // A finish chunk without a delta, and a usage chunk without choices.
  { choices: [{ index: 0, delta: null, finish_reason: "tool_calls" }] },
  { choices: [{ index: 0, finish_reason: "stop" }] },
  { choices: null },
  { error: { message: null } },
] satisfies OpenAiChatCompletionsEvent[];
readStructured(compatibleChunks, { integration: openAIChatCompletions });
for (const chunk of compatibleChunks) createStructuredStream(openAIChatCompletions).pushAll(chunk);

// The chunk fields @cerebras/cerebras_cloud_sdk 1.92.0 declares in
// resources/chat/completions.d.ts, with its optional and nullable modifiers.
// `client.chat.completions.create({ ..., stream: true })` yields a union of
// the whole response, a chunk, and an error chunk.
type CerebrasChatCompletion =
  | {
      id: string;
      object: "chat.completion";
      choices: Array<{
        index: number;
        finish_reason?: "stop" | "length" | "content_filter" | "tool_calls" | null;
        message: { role: "assistant" | "user" | "system" | "tool"; content?: string | null };
      }>;
    }
  | {
      id: string;
      object: "chat.completion.chunk";
      choices?: Array<{
        index: number;
        delta?: {
          content?: string | null;
          tool_calls?: Array<{
            function: { arguments?: string | null; name?: string | null };
            type: "function";
            id?: string | null;
            index?: number | null;
          }> | null;
        } | null;
        finish_reason?: "stop" | "length" | "content_filter" | "tool_calls" | null;
      }> | null;
      usage?: { total_tokens: number } | null;
    }
  | {
      error: { id?: string | null; code?: string | null; message?: string | null; type?: string | null };
      status_code: number;
    };
declare const cerebrasChunks: AsyncIterable<CerebrasChatCompletion>;
readStructured(cerebrasChunks, { integration: openAIChatCompletions });

// Shapes the adapter rejects at runtime stay type errors.
// @ts-expect-error A finished choice needs its index.
createStructuredStream(openAIChatCompletions).pushAll({ choices: [{ index: null, delta: null, finish_reason: "stop" }] });
// @ts-expect-error A tool call ID is a string.
createStructuredStream(openAIChatCompletions).pushAll({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 1 }] } }] });
declare const responseEvents: AsyncIterable<ResponseStreamEvent>;
// @ts-expect-error Responses events go to `openAI`.
readStructured(responseEvents, { integration: openAIChatCompletions });
