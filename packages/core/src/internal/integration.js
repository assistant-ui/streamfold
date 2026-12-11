import {
  annotateError,
  isStructuredStreamError,
  streamError,
} from "./errors.js";
import { emitDiagnostic } from "./diagnostics.js";
import { describe, invalidOptions, isOptionsObject } from "./options.js";
import { builtinPush } from "./builtin-push.js";

const integrationStates = new WeakMap();

// Exported factory names, so argument errors can show the corrected call.
const factoryNames = {
  "ag-ui": "agUI",
  anthropic: "anthropic",
  "assistant-ui": "assistantUI",
  bedrock: "bedrock",
  cohere: "cohere",
  gemini: "gemini",
  langchain: "langchain",
  "langchain-stream-events": "langchainStreamEvents",
  "mistral-chat": "mistralChat",
  "mistral-conversations": "mistralConversations",
  openai: "openAI",
  "openai-agents": "openAIAgents",
  "openai-chat-completions": "openAIChatCompletions",
  openrouter: "openRouter",
  pi: "pi",
  strands: "strands",
  "vercel-ai": "vercelAI",
};
// Checked by shape rather than class, so a pool from another copy of the
// package still works.
const poolMethods = ["start", "push", "finish", "abort", "has"];

// This package's own pool push returns these keys in this order, so its update
// is built without a spread. Any other push, such as another copy of the
// package's, a subclass override, the caller's own, or a wrapper installed on
// the pool or on `StructuredStreamPool.prototype`, keeps the spread and
// whatever keys it returns.
const typedUpdate = (pool, result) =>
  pool.push === builtinPush
    ? {
        type: "update",
        id: result.id,
        bytesSeen: result.bytesSeen,
        depth: result.depth,
        complete: result.complete,
        inString: result.inString,
        changes: result.changes,
        partialValue: result.partialValue,
      }
    : { type: "update", ...result };

// Reports every invalid argument at once, before any event arrives, instead of
// failing on the first event with an unrelated error.
const assertArguments = (pool, adapter, options) => {
  const name = factoryNames[adapter];
  const issues = [];
  if (!poolMethods.every((method) => typeof pool?.[method] === "function")) {
    issues.push(
      `\`${name}\` takes a StructuredStreamPool or undefined as its first argument (received ${describe(pool)}); pass limits to \`createStructuredStreamPool(limits)\`, or as \`limits\` to \`readStructured\`, and options as the second argument: \`${name}(createStructuredStreamPool(limits), { onDiagnostic })\``,
    );
  }
  if (!isOptionsObject(options)) {
    issues.push(`\`${name}\` options must be an object or undefined (received ${describe(options)})`);
  } else if (options.onDiagnostic !== undefined && typeof options.onDiagnostic !== "function") {
    issues.push(
      `\`onDiagnostic\` must be a function or undefined (received ${describe(options.onDiagnostic)})`,
    );
  }
  if (issues.length > 0) {
    throw invalidOptions(
      issues.map((message) => ({ message, range: false })),
      { adapter },
    );
  }
};

// A reader clears this after every event. Writing an array's length costs a
// runtime call even when it is already 0, so the write is skipped then.
export const clearCompletionHistory = (stream) => {
  const state = integrationStates.get(stream);
  if (state !== undefined && state.completed.length !== 0) state.completed.length = 0;
};

export const disposeIntegration = (stream) => {
  const state = integrationStates.get(stream);
  if (state === undefined) return;
  state.completed.length = 0;
  state.completedIds.clear();
  state.startedIds.clear();
  state.clearActive?.();
};

export const createIntegration = (
  pool,
  accept,
  finishActive,
  adapter,
  options = {},
  clearActive,
) => {
  assertArguments(pool, adapter, options);
  const completed = [];
  const completedIds = new Set();
  // Calls this stream started in the current response, and whether it
  // completed each one. A call that has left the pool is closed. If the adapter
  // didn't complete it, it was ended outside the adapter, usually by
  // `pool.abort(id)` cancelling it, and its remaining deltas and completions are
  // dropped so cancelling one call doesn't fail the others. Only a new start
  // for the ID begins a new call. A step boundary or the end of the response
  // forgets the closed calls.
  const startedIds = new Map();
  const isClosed = (id) => !pool.has(id) && startedIds.has(id);
  const isDetached = (id) => startedIds.get(id) === false && !pool.has(id);
  let failure;
  let batch;
  let eventType;
  let receivedEvents = false;
  let matched = false;
  let reportedNoMatch = false;

  const diagnose = (diagnostic) =>
    emitDiagnostic(options, { adapter, eventType, ...diagnostic });
  const unmatched = (message, id) =>
    diagnose({
      code: "UNMATCHED_TOOL_EVENT",
      message,
      id,
    });
  const record = (type, result) => {
    matched = true;
    if (batch !== undefined)
      batch.push(type === "update" ? typedUpdate(pool, result) : { type, ...result });
    return result;
  };
  const missingId = (id) => {
    if (id !== undefined && id !== null) return false;
    unmatched("Tool event is missing its call id");
    return true;
  };

  const complete = (id, finalChunk) => {
    if (missingId(id) || isDetached(id)) return undefined;
    if (!pool.has(id) && completedIds.has(id)) return undefined;
    const finalText = finalChunk?.();
    if (!pool.has(id)) {
      if (finalChunk === undefined) {
        unmatched("Tool completion has no matching active call", id);
        return undefined;
      }
      record("start", pool.start(id, finalText));
    }
    const result = pool.finish(id, finalText);
    startedIds.set(id, true);
    completed.push(result);
    completedIds.add(id);
    return record("complete", result);
  };
  const operations = {
    start(id, initialChunk) {
      if (missingId(id)) return undefined;
      const result = pool.start(id, initialChunk);
      startedIds.set(id, false);
      return record("start", result);
    },
    push: (id, delta) =>
      missingId(id) || isDetached(id) ? undefined : record("update", pool.push(id, delta)),
    has: (id) => pool.has(id),
    closed: isClosed,
    // A new step can retry or reuse the ID of a call an earlier step cancelled
    // or completed, even with no start. Repeated completions are only ignored
    // within the step that completed the call.
    forgetClosed() {
      for (const id of startedIds.keys()) if (!pool.has(id)) startedIds.delete(id);
      completedIds.clear();
    },
    complete,
    unmatched,
    // A recognized call the adapter cannot parse still counts as a tool event.
    skipped(message, id) {
      matched = true;
      diagnose({ code: "SKIPPED_TOOL_CALL", message, id });
    },
  };

  const releaseActive = () => {
    clearActive?.();
    startedIds.clear();
    for (const id of pool.activeIds) pool.abort(id);
  };
  const fail = (error) => {
    const original =
      error instanceof Error ? error : new Error("Integration failed");
    failure = isStructuredStreamError(original)
      ? annotateError(original, { adapter, eventType })
      : streamError(original, "INTEGRATION_ERROR", { adapter, eventType });
    releaseActive();
    diagnose({
      code: "STREAM_ERROR",
      message: failure.message,
      error: failure,
      id: failure.id,
    });
    return failure;
  };

  const push = (event, collect) => {
    if (failure !== undefined) throw failure;
    receivedEvents = true;
    // An `onDiagnostic` callback can push into this stream while an event is
    // still being read, so each call keeps its own batch and restores the
    // outer call's state when it returns.
    const outerBatch = batch;
    const outerEventType = eventType;
    const updates = collect ? [] : undefined;
    batch = updates;
    try {
      // LangChain's ChatModelStreamEvent names its type `event`.
      const type = event?.type ?? event?.event_type ?? event?.event;
      eventType =
        typeof type === "string"
          ? type
          : event?.tool_call_chunks
            ? "tool_call_chunks"
            : undefined;
      const update = accept(event, operations);
      if (failure !== undefined) throw failure;
      return collect ? updates : update;
    } catch (error) {
      if (failure === undefined) throw fail(error);
      // A nested call failed the stream. Release calls this event started
      // since, and report that first failure rather than a later symptom.
      releaseActive();
      throw failure;
    } finally {
      batch = outerBatch;
      eventType = outerEventType;
    }
  };

  const stream = {
    push: (event) => push(event, false),
    pushAll: (event) => push(event, true),
    finish() {
      if (failure !== undefined) throw failure;
      try {
        finishActive?.(complete);
        for (const id of pool.activeIds) complete(id);
        // Only closed calls are left; the response is over.
        startedIds.clear();
        if (receivedEvents && !matched && !reportedNoMatch) {
          reportedNoMatch = true;
          diagnose({
            code: "NO_TOOL_EVENTS",
            message:
              "No tool argument events matched this adapter; text-only streams are valid, otherwise check the event format",
          });
        }
        return [...completed];
      } catch (error) {
        throw fail(error);
      }
    },
  };
  integrationStates.set(stream, { completed, completedIds, startedIds, clearActive });
  return stream;
};

const emptyObject = () => "{}";
const hasText = (chunk) => typeof chunk === "string" && chunk.trim() !== "";

// Tracks started calls that have received no non-whitespace argument text, so
// adapters can complete them as `{}` the way the provider SDKs do. Each entry
// records whether the call's closing event arrived: without it, an empty call
// at the end of the stream is a dropped connection, not a no-argument call.
export const createEmptyArguments = () => {
  const ids = new Map();
  return {
    start(update, id, initialChunk) {
      if (update !== undefined && !hasText(initialChunk)) ids.set(id, false);
      return update;
    },
    push(update, id, delta) {
      if (hasText(delta)) ids.delete(id);
      return update;
    },
    close(id) {
      if (ids.has(id)) ids.set(id, true);
    },
    assertClosed(pool, describe, cause) {
      for (const [id, closed] of ids) {
        if (!closed && pool.has(id)) {
          throw streamError(
            new Error(describe(id), cause === undefined ? undefined : { cause }),
            "INTEGRATION_ERROR",
            { id },
          );
        }
      }
    },
    finalChunk: (id) => (ids.delete(id) ? emptyObject : undefined),
    delete: (id) => ids.delete(id),
    clear: () => ids.clear(),
  };
};

// Starts the call on its first delta, but never a call that closed in this
// response: a cancelled call's later deltas are dropped, and a delta after a
// completion fails with `UNKNOWN_STREAM`, as a push without a start does.
export const append = (operations, id, delta) => {
  if (!operations.has(id) && !operations.closed(id) && operations.start(id) === undefined)
    return undefined;
  return operations.push(id, delta);
};
