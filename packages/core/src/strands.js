import { createStructuredStreamPool } from "./index.js";
import { streamError } from "./internal/errors.js";
import { createIntegration } from "./internal/integration.js";

// Stop reasons that mean the model ran out of room, so tool input may be cut off.
const LENGTH_STOP_REASONS = new Set(["maxTokens", "modelContextWindowExceeded"]);

export const strands = (pool = createStructuredStreamPool(), options) => {
  // Strands aggregates one content block at a time, so at most one call is open.
  let current;
  let hasInput = false;
  const clear = () => {
    current = undefined;
    hasInput = false;
  };
  const assertClosed = (ending) => {
    if (current === undefined) return;
    throw streamError(
      new Error(
        `Strands ${ending} before modelContentBlockStopEvent for tool use ${current}; consume the complete agent stream or abort it.`,
      ),
      "INTEGRATION_ERROR",
      { id: current },
    );
  };
  return createIntegration(
    pool,
    (input, calls) => {
      if (input.type === "afterModelCallEvent") {
        const { error } = input;
        if (error === undefined) return undefined;
        if (input.retry !== true) {
          throw new Error(error.message || "Strands model call failed", { cause: error });
        }
        // The agent retries with a new model call, so the failed attempt's input is gone.
        if (current !== undefined) pool.abort(current);
        clear();
        return undefined;
      }
      const event = input.type === "modelStreamUpdateEvent" ? input.event : input;
      switch (event.type) {
        case "modelContentBlockStartEvent": {
          if (current !== undefined) {
            const next = event.start?.toolUseId ?? "a content block";
            throw streamError(
              new Error(
                `Strands started ${next} before tool use ${current} stopped; Strands keeps one content block open at a time and would drop the earlier input.`,
              ),
              "INTEGRATION_ERROR",
              { id: current },
            );
          }
          if (event.start?.type !== "toolUseStart") return undefined;
          const id = event.start.toolUseId;
          if (!id) {
            calls.unmatched("Strands toolUseStart has no toolUseId");
            return undefined;
          }
          const update = calls.start(id);
          current = id;
          return update;
        }
        case "modelContentBlockDeltaEvent": {
          if (event.delta?.type !== "toolUseInputDelta") return undefined;
          if (current === undefined) {
            calls.unmatched("Strands toolUseInputDelta has no open tool use");
            return undefined;
          }
          if (event.delta.input !== "") hasInput = true;
          return calls.push(current, event.delta.input);
        }
        case "modelContentBlockStopEvent": {
          if (current === undefined) return undefined;
          const id = current;
          const empty = !hasInput;
          clear();
          // Strands parses a tool use without input text as {}.
          return calls.complete(id, empty ? () => "{}" : undefined);
        }
        case "modelMessageStopEvent":
          if (LENGTH_STOP_REASONS.has(event.stopReason)) {
            throw new Error(`Strands model stopped with ${event.stopReason}`, { cause: event });
          }
          assertClosed("message stopped");
      }
      return undefined;
    },
    () => assertClosed("stream ended"),
    "strands",
    options,
    clear,
  );
};

export { strands as createStructuredStream };
