import { toAISdkStream } from "@mastra/ai-sdk";
import { createStructuredStreamPool, readStructured } from "streamfold";
import { vercelAI } from "streamfold/vercel-ai";

/** @typedef {import("streamfold/vercel-ai").VercelAiToolInputEvent} VercelAiToolInputEvent */

/**
 * `vercelAI` for the chunks from `toAISdkStream(output, { from: "agent" })`.
 * When a model stream fails mid-call, Mastra retries the model or falls back
 * to the next one in a new step. Nothing closes the call the failed attempt
 * left open, so this discards calls that are still open when a step starts.
 *
 * @type {import("streamfold").BatchStructuredStreamIntegration<VercelAiToolInputEvent>}
 */
export const mastraAgent = (pool = createStructuredStreamPool(), options) => {
  const stream = vercelAI(pool, options);
  const { push, pushAll } = stream;
  /** @param {VercelAiToolInputEvent} event */
  const discardAbandoned = (event) => {
    if (event.type === "start-step") for (const id of pool.activeIds) pool.abort(id);
  };
  // Keep the integration instance so the managed reader can dispose its state.
  return Object.assign(stream, {
    /** @param {VercelAiToolInputEvent} event */
    push: (event) => {
      discardAbandoned(event);
      return push(event);
    },
    /** @param {VercelAiToolInputEvent} event */
    pushAll: (event) => {
      discardAbandoned(event);
      return pushAll(event);
    },
  });
};

/**
 * Pass a function that starts the run with the given signal, such as
 * `(signal) => agent.stream(messages, { abortSignal: signal })`. Leaving the
 * loop early, an abort, or a failed read aborts the run.
 *
 * @template OUTPUT
 * @param {(signal: AbortSignal) => PromiseLike<import("@mastra/core/stream").MastraModelOutput<OUTPUT>>} startRun
 * @param {{ signal?: AbortSignal | undefined }} [options]
 */
export async function* readToolInputs(startRun, { signal } = {}) {
  const controller = new AbortController();
  const runSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  runSignal.throwIfAborted();
  try {
    const output = await startRun(runSignal);
    const chunks = toAISdkStream(output, {
      from: "agent",
      version: "v7",
      // The default error text is the whole error as JSON, stack included.
      onError: (error) => (error instanceof Error ? error.message : String(error)),
    });
    yield* readStructured(chunks, {
      integration: mastraAgent,
      limits: { snapshots: "immutable" },
      signal: runSignal,
    });
  } finally {
    // Cancelling the UI message stream does not stop the agent run.
    controller.abort();
  }
}
