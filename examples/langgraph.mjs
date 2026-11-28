import { createStructuredStreamPool, readStructured } from "streamfold";
import { langchain } from "streamfold/langchain";

/**
 * One `[message, metadata]` tuple from `graph.stream(input, { streamMode: "messages" })`.
 * @typedef {readonly [
 *   message: {
 *     readonly id?: string | undefined,
 *     readonly tool_call_chunks?: import("streamfold/langchain").LangChainToolCallMessage["tool_call_chunks"],
 *   },
 *   metadata?: Readonly<Record<string, unknown>> | undefined,
 * ]} LangGraphMessage
 * @typedef {{ readonly messageId: string, readonly node: string | undefined }} ModelCall
 * @typedef {import("streamfold").StructuredStreamLifecycleUpdate<string> & ModelCall} ModelCallUpdate
 * @typedef {import("streamfold").CompletedStructuredStream<string> & ModelCall & {
 *   readonly type: "complete",
 * }} ModelCallCompletion
 */

/**
 * A `readStructured` adapter for LangGraph's messages stream mode. LangGraph
 * gives a chat model run's later chunks the ID of its first one, so each model
 * call gets its own `langchain()` reader and pool. Parallel nodes that both
 * stream tool index 0 then can't close or receive each other's calls.
 *
 * @param {import("streamfold").StructuredStreamAdapterOptions} [options]
 */
export function langGraphMessages({ onDiagnostic, ...limits } = {}) {
  /**
   * @type {Map<string, {
   *   messageId: string,
   *   node: string | undefined,
   *   pool: import("streamfold").StructuredStreamPool<string>,
   *   reader: ReturnType<typeof langchain>,
   * }>}
   */
  const calls = new Map();
  /** @type {unknown} */
  let failure;
  const dispose = () => {
    for (const { pool } of calls.values()) for (const id of pool.activeIds) pool.abort(id);
  };
  /**
   * @template T
   * @param {() => T} run
   * @returns {T}
   */
  const terminal = (run) => {
    if (failure !== undefined) throw failure;
    try {
      return run();
    } catch (error) {
      // One failed call ends the whole read, so the other calls' parsers go too.
      failure = error;
      dispose();
      throw error;
    }
  };

  return {
    /**
     * @param {LangGraphMessage} event
     * @returns {ModelCallUpdate[]}
     */
    pushAll: ([message, metadata]) =>
      terminal(() => {
        // Text chunks, tool results, and whole messages from models that don't
        // stream have no tool call chunks.
        if (!Array.isArray(message.tool_call_chunks) || message.tool_call_chunks.length === 0)
          return [];
        const messageId = message.id;
        if (typeof messageId !== "string" || messageId === "") {
          throw new TypeError(
            'A message with tool call chunks has no `id`. Pass the tuples from `graph.stream(input, { streamMode: "messages" })`.',
          );
        }
        // A provider can supply its own message ID, and some repeat them across
        // requests. The node task's namespace keeps parallel nodes apart anyway.
        const key = JSON.stringify([metadata?.checkpoint_ns ?? null, messageId]);
        let call = calls.get(key);
        if (call === undefined) {
          const pool = createStructuredStreamPool(limits);
          const node = metadata?.langgraph_node;
          call = {
            messageId,
            node: typeof node === "string" ? node : undefined,
            pool,
            reader: langchain(pool, { onDiagnostic }),
          };
          calls.set(key, call);
        }
        const { node, reader } = call;
        return reader.pushAll(message).map((update) => ({ ...update, messageId, node }));
      }),
    /** @returns {ModelCallCompletion[]} */
    finish: () =>
      terminal(() => {
        /** @type {ModelCallCompletion[]} */
        const completed = [];
        for (const { messageId, node, pool, reader } of calls.values()) {
          // LangChain's finish() returns its history with new completions last.
          const pending = pool.size;
          if (pending === 0) continue;
          for (const result of reader.finish().slice(-pending))
            completed.push({ type: "complete", ...result, messageId, node });
        }
        return completed;
      }),
    dispose,
    /** Active argument parsers across every model call. */
    get size() {
      let size = 0;
      for (const { pool } of calls.values()) size += pool.size;
      return size;
    },
  };
}

/**
 * Pass the stream from `graph.stream(input, { streamMode: "messages", signal })`
 * and the same signal. Leaving the loop early cancels the graph run.
 *
 * @param {AsyncIterable<LangGraphMessage> | ReadableStream<LangGraphMessage>} messages
 * @param {{ signal?: AbortSignal | undefined }} [options]
 */
export function readToolInputs(messages, { signal } = {}) {
  return /** @type {AsyncGenerator<ModelCallUpdate, void, unknown>} */ (
    readStructured(messages, {
      adapter: langGraphMessages,
      limits: { snapshots: "immutable" },
      signal,
    })
  );
}
