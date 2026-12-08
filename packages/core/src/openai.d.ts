import type {
  BatchEventStructuredStream,
  BatchStructuredStreamIntegration,
  StructuredStreamIntegrationOptions,
  StructuredStreamPool,
} from "./index.js";

export type OpenAiResponsesToolEvent =
  | {
      readonly type: "response.output_item.added";
      readonly item: {
        readonly type: string;
        readonly id: string;
      };
    }
  | {
      readonly type: "response.function_call_arguments.delta";
      readonly item_id: string;
      readonly delta: string;
    }
  | {
      readonly type: "response.function_call_arguments.done";
      readonly item_id: string;
      readonly arguments: string;
    }
  | {
      readonly type: "response.mcp_call_arguments.delta";
      readonly item_id: string;
      readonly delta: string;
    }
  | {
      readonly type: "response.mcp_call_arguments.done";
      readonly item_id: string;
      readonly arguments: string;
    }
  | {
      /** Completes an `mcp_call` item that is still open; other items are ignored. */
      readonly type: "response.output_item.done";
      readonly item: {
        readonly type: string;
        readonly id: string;
        readonly arguments?: string | undefined;
      };
    }
  | { readonly type: string }
  | {
      readonly type: string;
      readonly [key: string]: unknown;
    };

/**
 * Parse tool arguments from one Responses stream: `function_call` items and
 * remote MCP `mcp_call` items. A call completes on its `arguments.done` event;
 * an MCP call still open at `response.output_item.done` completes from the
 * item's `arguments`. `response.mcp_call.completed` and `.failed` report the
 * remote tool's outcome and are ignored. This adapter never executes tools.
 */
export const openAI: BatchStructuredStreamIntegration<
  OpenAiResponsesToolEvent,
  string
>;

export function createStructuredStream(
  pool?: StructuredStreamPool<string>,
  options?: StructuredStreamIntegrationOptions,
): BatchEventStructuredStream<OpenAiResponsesToolEvent, string>;

/**
 * Structural input for decoded Chat Completions chunks, not raw SSE bytes.
 * Compatible servers send `null` where OpenAI omits a field, and some omit the
 * tool `index`; the adapter reads both as omitted.
 */
export type OpenAiChatCompletionsEvent =
  | {
      readonly choices?: readonly {
        readonly index: number;
        readonly finish_reason?: string | null | undefined;
        readonly delta?: {
          readonly content?: string | null | undefined;
          readonly function_call?: unknown;
          readonly tool_calls?: readonly {
            readonly index?: number | null | undefined;
            readonly id?: string | null | undefined;
            readonly type?: string | null | undefined;
            readonly function?: {
              readonly name?: string | null | undefined;
              readonly arguments?: string | null | undefined;
            } | undefined;
            readonly custom?: unknown;
          }[] | null | undefined;
        } | null | undefined;
      }[] | null | undefined;
    }
  | { readonly error: Error | { readonly message?: string | null | undefined } };

/**
 * Parse function tool arguments from one Chat Completions request.
 * Completes a choice on `tool_calls` or `stop`; rejects truncated EOF and
 * failed choices. Non-function tools, text, and usage chunks are ignored.
 * Use `openAI` for Responses events. This adapter never executes tools.
 * @example
 * for await (const update of readStructured(chunks, { integration: openAIChatCompletions })) {
 *   renderInput(update.id, update.partialValue);
 * }
 */
export const openAIChatCompletions: BatchStructuredStreamIntegration<
  OpenAiChatCompletionsEvent,
  string
>;
