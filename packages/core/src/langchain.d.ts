import type {
  BatchEventStructuredStream,
  BatchStructuredStreamIntegration,
  StructuredStreamIntegrationOptions,
  StructuredStreamPool,
} from "./index.js";

export interface LangChainToolCallChunk {
  readonly type?: string | undefined;
  readonly index?: number | string | undefined;
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly args?: string | undefined;
}

export interface LangChainToolCallMessage {
  /**
   * Read only for Anthropic `server_tool_use` blocks: their input arrives as
   * tool call chunks at the block's `index` with no `id`, and is skipped.
   */
  readonly content?: unknown;
  readonly tool_call_chunks?: readonly LangChainToolCallChunk[] | undefined;
}

export const langchain: BatchStructuredStreamIntegration<
  LangChainToolCallMessage,
  string
>;

export function createStructuredStream(
  pool?: StructuredStreamPool<string>,
  options?: StructuredStreamIntegrationOptions,
): BatchEventStructuredStream<LangChainToolCallMessage, string>;

/** A content block from `@langchain/core`; only tool call blocks are read. */
export interface LangChainContentBlock {
  readonly type: string;
  readonly id?: string | undefined;
  readonly args?: unknown;
  readonly error?: unknown;
}

/** A content block delta from `@langchain/core`. */
export interface LangChainContentBlockDelta {
  readonly type: string;
  /** `tool-call-delta`: a slice to append to the call's argument text. */
  readonly args?: string | undefined;
  /** `block-delta`: fields to merge; `args` is a snapshot of the text so far. */
  readonly fields?:
    | {
        readonly type: string;
        readonly id?: unknown;
        readonly args?: unknown;
      }
    | undefined;
}

/**
 * Structural input for `ChatModelStreamEvent`s from `@langchain/core`: one
 * handle from LangGraph's `graph.streamEvents(input, { version: "v3" })`
 * `run.messages`, or one chat model's `streamEvents()` stream.
 */
export type LangChainStreamEvent =
  | {
      readonly event: "content-block-start" | "content-block-finish";
      readonly index: number;
      readonly content: LangChainContentBlock;
    }
  | {
      readonly event: "content-block-delta";
      readonly index: number;
      readonly delta: LangChainContentBlockDelta;
    }
  | {
      readonly event: "error";
      readonly message: string;
      readonly code?: string | undefined;
    }
  | { readonly event: string };

/**
 * Parse tool call arguments from one LangChain model call's stream events.
 * A `tool_call_chunk` block starts a call. `tool-call-delta` slices append to
 * its arguments; `block-delta` snapshots must extend the text already
 * received, and a snapshot that rewrites it fails. A call completes at its
 * `content-block-finish` with a `tool_call`; with no argument text, the
 * finished `args` object is used. `invalid_tool_call`, an `error` event, and a
 * call still open at `message-finish` or EOF fail the read. Text, reasoning,
 * and server tool call blocks are ignored, including a server tool call cut
 * off as `invalid_tool_call`. This adapter never executes tools.
 * @example
 * const run = await graph.streamEvents(input, { version: "v3", signal });
 * for await (const message of run.messages) {
 *   for await (const update of readStructured(message, { integration: langchainStreamEvents, signal })) {
 *     renderInput(message.node, update.id, update.partialValue);
 *   }
 * }
 */
export const langchainStreamEvents: BatchStructuredStreamIntegration<
  LangChainStreamEvent,
  string
>;
