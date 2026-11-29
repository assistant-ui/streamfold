import { createStructuredStreamPool, readStructured } from "streamfold";
import { langchain, langchainStreamEvents } from "streamfold/langchain";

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

/**
 * One model call from `run.messages`, where
 * `run = await graph.streamEvents(input, { version: "v3" })`.
 * @typedef {AsyncIterable<import("streamfold/langchain").LangChainStreamEvent> & {
 *   readonly node?: string | undefined,
 *   readonly namespace?: readonly string[] | undefined,
 * }} ModelCallHandle
 * @typedef {{
 *   readonly node: string | undefined,
 *   readonly namespace: readonly string[] | undefined,
 * }} RunCall
 * @typedef {import("streamfold").StructuredStreamLifecycleUpdate<string> & RunCall} RunCallUpdate
 */

/**
 * Reads tool inputs from every model call in a LangGraph v3 run. Each
 * `run.messages` handle is one model call, so it gets its own
 * `langchainStreamEvents()` reader and pool. Handles are read at the same time,
 * so parallel nodes stream together, and each call completes at its
 * `content-block-finish` instead of at the end of the run.
 *
 * Pass the signal you gave `streamEvents`, and abort it if you leave the loop
 * early: in LangGraph 1.7.5, `run.abort()` doesn't stop the graph. A failed
 * read stops the other readers but not the graph.
 *
 * @param {{ readonly messages: AsyncIterable<ModelCallHandle> }} run
 * @param {{
 *   signal?: AbortSignal | undefined,
 *   integration?: import("streamfold").BatchStructuredStreamIntegration<
 *     import("streamfold/langchain").LangChainStreamEvent
 *   > | undefined,
 * }} [options] `integration` replaces `langchainStreamEvents`, for example to wrap it.
 * @returns {AsyncGenerator<RunCallUpdate, void, unknown>}
 */
export async function* readRunToolInputs(run, { signal, integration = langchainStreamEvents } = {}) {
  // Stops every reader when one fails or the caller leaves the loop.
  const stop = new AbortController();
  const readSignal = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]);
  /** @type {RunCallUpdate[]} */
  const ready = [];
  /** @type {{ error: unknown } | undefined} */
  let failure;
  // The `run.messages` loop, plus one per model call still being read.
  let pending = 1;
  let wake = () => {};
  const done = () => {
    pending -= 1;
    wake();
  };
  /** @param {unknown} error */
  const fail = (error) => {
    failure ??= { error };
    stop.abort(error);
    done();
  };
  /** @param {ModelCallHandle} message */
  const read = async (message) => {
    const { node, namespace } = message;
    for await (const update of readStructured(message, {
      integration,
      limits: { snapshots: "immutable" },
      signal: readSignal,
    })) {
      ready.push({ ...update, node, namespace });
      wake();
    }
  };
  (async () => {
    for await (const message of run.messages) {
      if (stop.signal.aborted) return;
      pending += 1;
      read(message).then(done, fail);
    }
  })().then(done, fail);

  try {
    while (true) {
      const update = ready.shift();
      if (update !== undefined) {
        yield update;
        continue;
      }
      if (failure !== undefined) throw failure.error;
      if (pending === 0) return;
      await new Promise((resolve) => {
        wake = () => resolve(undefined);
      });
    }
  } finally {
    // Readers still waiting on a handle release their parsers.
    stop.abort();
  }
}
