import { createStructuredStreamPool } from "./index.js";
import { streamError } from "./internal/errors.js";
import { createIntegration } from "./internal/integration.js";

// When a hop's `interaction.completed` reports `requires_continuation` or
// `in_progress` with a continuation token, `@google/genai` requests another hop
// and yields its events on the same stream. `completed`, `requires_action`, and
// `idle` end the interaction.
const finished = new Set(["completed", "requires_action", "idle"]);
const continuing = new Set(["requires_continuation", "in_progress"]);
const failed = new Set(["failed", "cancelled", "incomplete", "budget_exceeded"]);

const isPlaceholder = (args) =>
  args === undefined ||
  args === null ||
  args === "" ||
  (typeof args === "object" && JSON.stringify(args) === "{}");

export const gemini = (pool = createStructuredStreamPool(), options) => {
  // Every call that has not been finalized, in start order. A call outlives
  // the hop that started it when the hop's decode limit cuts it off.
  const pending = new Set();
  // Step indices number the steps of one hop, so they route events only until
  // that hop ends.
  const callsByIndex = new Map();
  // Calls cut off when their hop ended, by id, until a later hop resumes them.
  const cutOff = new Map();
  // The last hop's interaction while the interaction continues in a later hop.
  let continuation;

  const endHop = () => {
    for (const call of callsByIndex.values()) {
      if (!call.stopped && pool.has(call.id)) cutOff.set(call.id, call);
    }
    callsByIndex.clear();
  };
  const assertResumed = () => {
    if (cutOff.size === 0) return;
    const [id] = cutOff.keys();
    throw streamError(
      new Error(
        `Gemini function call ${id} was cut off when its hop ended, and no later hop resumed it with a step.start for the same id; pass every hop of the interaction to the same integration, in order.`,
      ),
      "INTEGRATION_ERROR",
      { id },
    );
  };
  const clear = () => {
    pending.clear();
    callsByIndex.clear();
    cutOff.clear();
    continuation = undefined;
  };
  const completeCalls = (complete, endOfStream = false) => {
    for (const { id, emptyArguments, stopped } of pending) {
      if (endOfStream && emptyArguments && !stopped) {
        throw streamError(
          new Error(
            `Gemini stream ended before step.stop for function call ${id}; consume the complete SDK stream or abort it.`,
          ),
          "INTEGRATION_ERROR",
          { id },
        );
      }
      complete(id, emptyArguments ? () => "{}" : undefined);
    }
    clear();
  };

  return createIntegration(
    pool,
    (event, calls) => {
      if (event.event_type === "error") {
        throw new Error(event.error?.message ?? "Gemini stream failed", { cause: event.error });
      }
      if (event.event_type === "interaction.created") {
        endHop();
        return undefined;
      }
      if (
        event.event_type === "step.start" &&
        event.step.type === "function_call"
      ) {
        const open = callsByIndex.get(event.index);
        if (open !== undefined) {
          throw new Error(
            `Gemini step.start reused index ${event.index} of function call ${open.id} before the interaction completed; use one integration per interaction and pass its events in order.`,
          );
        }
        const resumed = cutOff.get(event.step.id);
        if (resumed !== undefined) {
          if (!isPlaceholder(event.step.arguments)) {
            throw streamError(
              new Error(
                `Gemini step.start resumed function call ${resumed.id} with initial arguments after its hop was cut off; it can't be told whether they repeat or continue the argument text already received.`,
              ),
              "INTEGRATION_ERROR",
              { id: resumed.id },
            );
          }
          cutOff.delete(resumed.id);
          callsByIndex.set(event.index, resumed);
          return undefined;
        }
        const initial =
          typeof event.step.arguments === "string"
            ? event.step.arguments
            : event.step.arguments
              ? JSON.stringify(event.step.arguments)
              : "";
        const emptyArguments =
          typeof event.step.arguments === "object" && initial === "{}";
        const call = { id: event.step.id, emptyArguments, stopped: false };
        pending.add(call);
        callsByIndex.set(event.index, call);
        return calls.start(event.step.id, emptyArguments ? "" : initial);
      }

      if (
        event.event_type === "step.delta" &&
        (event.delta.type === "arguments_delta" || event.delta.type === "arguments")
      ) {
        const call = callsByIndex.get(event.index);
        if (call !== undefined) {
          const text = event.delta.type === "arguments_delta"
            ? event.delta.arguments ?? ""
            : event.delta.partial_arguments;
          if (text !== "") call.emptyArguments = false;
          return calls.push(call.id, text);
        }
        calls.unmatched("Arguments delta has no matching function call index");
      }

      if (event.event_type === "step.stop") {
        const call = callsByIndex.get(event.index);
        if (call !== undefined) call.stopped = true;
        return undefined;
      }

      if (event.event_type === "interaction.status_update") {
        if (failed.has(event.status)) {
          throw new Error(`Gemini interaction ${event.status}`, { cause: event });
        }
        return undefined;
      }

      if (
        event.event_type === "interaction.completed" ||
        event.event_type === "interaction.complete"
      ) {
        const interaction = event.interaction;
        const status = interaction?.status;
        if (failed.has(status)) {
          throw new Error(`Gemini interaction ${status}`, { cause: interaction });
        }
        if (continuing.has(status)) {
          continuation = interaction;
          endHop();
          return undefined;
        }
        if (status !== undefined && status !== null && !finished.has(status)) {
          throw new Error(
            `Gemini interaction completed with status ${status}, which is neither finished (completed, requires_action, idle) nor continuing (requires_continuation, in_progress); the read fails rather than complete function calls whose arguments may be incomplete.`,
            { cause: interaction },
          );
        }
        assertResumed();
        completeCalls(calls.complete);
      }
      return undefined;
    },
    (complete) => {
      if (continuation !== undefined) {
        throw new Error(
          `Gemini stream ended after a hop with status ${continuation.status}, before the interaction finished; keep the SDK's \`automatic_continuation\` enabled, or pass every hop's events to the same integration.`,
          { cause: continuation },
        );
      }
      assertResumed();
      completeCalls(complete, true);
    },
    "gemini",
    options,
    clear,
  );
};

export { gemini as createStructuredStream };
