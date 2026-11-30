import { readStructured } from "streamfold";
import { anthropic } from "streamfold/anthropic";

/**
 * @typedef {import("streamfold").StructuredStreamLifecycleUpdate<string> & {
 *   readonly turn: number,
 * }} TurnUpdate
 */

/**
 * Reads tool inputs from every turn of
 * `client.beta.messages.toolRunner({ ...params, stream: true })`. The runner
 * yields one message stream per request, and each gets its own `anthropic`
 * reader. Updates add the 1-based `turn`.
 *
 * Without `runToolsEagerly`, the runner calls your tools after a turn's reader
 * has finished and sends their results in the next request. Leaving the loop
 * early or a failed read aborts the request in flight, and no tool from that
 * turn runs. Pass the same signal to `toolRunner(params, { signal })` so an
 * abort also reaches a running tool.
 *
 * @param {AsyncIterable<AsyncIterable<import("streamfold/anthropic").AnthropicToolInputEvent>>} runner
 * @param {{ signal?: AbortSignal | undefined }} [options]
 * @returns {AsyncGenerator<TurnUpdate, void, unknown>}
 */
export async function* readToolInputs(runner, { signal } = {}) {
  signal?.throwIfAborted();
  let turn = 0;
  for await (const stream of runner) {
    turn += 1;
    for await (const update of readStructured(stream, {
      integration: anthropic,
      limits: { snapshots: "immutable" },
      signal,
    }))
      yield { ...update, turn };
  }
}
