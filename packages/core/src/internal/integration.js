import {
  annotateError,
  isStructuredStreamError,
  streamError,
} from "./errors.js";
import { emitDiagnostic } from "./diagnostics.js";
import { describe, invalidOptions, isOptionsObject } from "./options.js";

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

export const clearCompletionHistory = (stream) => {
  const state = integrationStates.get(stream);
  if (state !== undefined) state.completed.length = 0;
};

export const disposeIntegration = (stream) => {
  const state = integrationStates.get(stream);
  if (state === undefined) return;
  state.completed.length = 0;
  state.completedIds.clear();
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
    if (batch !== undefined) batch.push({ type, ...result });
    return result;
  };
  const missingId = (id) => {
    if (id !== undefined && id !== null) return false;
    unmatched("Tool event is missing its call id");
    return true;
  };

  const complete = (id, finalChunk) => {
    if (missingId(id)) return undefined;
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
    completed.push(result);
    completedIds.add(id);
    return record("complete", result);
  };
  const operations = {
    start: (id, initialChunk) =>
      missingId(id) ? undefined : record("start", pool.start(id, initialChunk)),
    push: (id, delta) =>
      missingId(id) ? undefined : record("update", pool.push(id, delta)),
    has: (id) => pool.has(id),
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
  integrationStates.set(stream, { completed, completedIds, clearActive });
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

export const append = (operations, id, delta) => {
  if (!operations.has(id) && operations.start(id) === undefined)
    return undefined;
  return operations.push(id, delta);
};
