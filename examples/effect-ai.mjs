import { Stream } from "effect";
import { AgUi, IdGenerator } from "effect/ai";
import { readStructured } from "streamfold";
import { agUI } from "streamfold/ag-ui";

/**
 * Reads tool inputs from an Effect AI response stream, such as
 * `LanguageModel.streamText({ prompt, toolkit })`, with its services already
 * provided. `AgUi.fromStreamParts` converts the parts to AG-UI events, and
 * `agUI` reads their `TOOL_CALL_*` events.
 *
 * A failure of the stream rejects the read with the original error. Leaving
 * the loop early, a failed read, or an abort interrupts the stream and runs
 * its finalizers.
 *
 * @template E
 * @param {import("effect").Stream.Stream<import("effect/ai").Response.AnyPart, E>} parts
 * @param {{ signal?: AbortSignal | undefined }} [options]
 */
export function readToolInputs(parts, { signal } = {}) {
  const events = parts.pipe(
    AgUi.fromStreamParts,
    // Only TOOL_CALL_RESULT events use the generated IDs.
    Stream.provideService(IdGenerator.IdGenerator, IdGenerator.defaultIdGenerator),
  );
  return readStructured(Stream.toAsyncIterable(events), {
    integration: agUI,
    limits: { snapshots: "immutable" },
    signal,
  });
}
