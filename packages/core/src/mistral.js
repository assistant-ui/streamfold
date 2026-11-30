import { createStructuredStreamPool } from "./index.js";
import { streamError } from "./internal/errors.js";
import { append, createIntegration } from "./internal/integration.js";
import { createChatCompletions } from "./internal/openai-chat-completions.js";
import { describe, isOptionsObject } from "./internal/options.js";

const fields = {
  adapter: "mistral-chat",
  toolCalls: "toolCalls",
  finishReason: "finishReason",
  unwrap: (frame) => frame.data,
  placeholderId: "null",
  getFinalText: (args) =>
    args !== null && typeof args === "object" && !Array.isArray(args)
      ? JSON.stringify(args)
      : undefined,
};

export const mistralChat = (pool, options) => createChatCompletions(pool, options, fields);

const adapter = "mistral-conversations";
const poolMethods = ["start", "push", "finish", "abort", "has"];
const decodedFrames = "pass frames decoded by the SDK's `beta.conversations` streams";

// Report every invalid argument at once, before any event arrives.
const assertArguments = (pool, options) => {
  const issues = [];
  if (pool !== undefined && !poolMethods.every((name) => typeof pool?.[name] === "function")) {
    issues.push(
      `\`mistralConversations\` takes a StructuredStreamPool or undefined as its first argument (received ${describe(pool)}); pass limits to \`createStructuredStreamPool(limits)\`, or as \`limits\` to \`readStructured\``,
    );
  }
  if (options !== undefined && !isOptionsObject(options)) {
    issues.push(
      `\`mistralConversations\` options must be an object or undefined (received ${describe(options)})`,
    );
  } else if (options?.onDiagnostic !== undefined && typeof options.onDiagnostic !== "function") {
    issues.push(
      `\`onDiagnostic\` must be a function or undefined (received ${describe(options.onDiagnostic)})`,
    );
  }
  if (issues.length > 0) {
    throw streamError(new TypeError(`${issues.join("; ")}.`), "INVALID_OPTIONS", { adapter });
  }
};

const closed = (status) =>
  streamError(
    new Error(
      `Mistral conversation integration has been ${status}; create one integration for each response.`,
    ),
    status === "disposed" ? "STREAM_DISPOSED" : "INTEGRATION_ERROR",
  );

const conflict = (message, id) => streamError(new Error(message), "INTEGRATION_ERROR", { id });

/**
 * Parse function arguments from one Mistral Conversations stream
 * (`startStream`, `appendStream`, or `restartStream`).
 */
export const mistralConversations = (pool, options) => {
  assertArguments(pool, options);
  // Conversations has no per-call end event, and parallel calls interleave by
  // output index, so every call stays open until conversation.response.done.
  const calls = new Map();
  const indexes = new Map();
  /** @type {"active" | "done" | "finished" | "disposed"} */
  let status = "active";
  const clear = () => {
    calls.clear();
    indexes.clear();
  };
  return createIntegration(
    pool ?? createStructuredStreamPool(),
    (frame, operations) => {
      if (status === "finished" || status === "disposed") throw closed(status);
      const event = frame?.data;
      // The SDK replaces an event that fails its schema with
      // `{ type: "UNKNOWN", raw, isUnknown: true }`.
      const decoded = event?.isUnknown !== true;
      const type = decoded ? event?.type : event.raw?.type;
      if (type === "conversation.response.error") {
        const message = decoded ? event.message : event.raw?.message;
        throw new Error(
          typeof message === "string" && message !== ""
            ? message
            : "Mistral conversation response failed",
          { cause: event },
        );
      }
      if (type === "conversation.response.done") {
        status = "done";
        let update;
        for (const id of calls.values()) update = operations.complete(id);
        clear();
        return update;
      }
      if (type !== "function.call.delta") return undefined;
      if (!decoded) {
        throw new Error(
          "The Mistral SDK could not decode a function.call.delta, so its argument text can't be routed to a tool call; check that `@mistralai/mistralai` matches the API, or report the event.",
        );
      }
      if (status === "done") {
        throw new Error(
          "Mistral conversation received a function.call.delta after conversation.response.done; create one integration for each response.",
        );
      }
      const { outputIndex: index, toolCallId: id, arguments: text } = event;
      if (typeof id !== "string" || id === "") {
        throw new Error(`Mistral conversation function.call.delta is missing its \`toolCallId\`; ${decodedFrames}.`);
      }
      if (!Number.isSafeInteger(index) || index < 0) {
        throw new Error(
          `Mistral conversation function.call.delta needs a nonnegative integer \`outputIndex\`; ${decodedFrames}.`,
        );
      }
      if (typeof text !== "string") {
        throw new Error(`Mistral conversation function.call.delta needs string \`arguments\`; ${decodedFrames}.`);
      }
      const current = calls.get(index);
      if (current === undefined) {
        if (indexes.has(id)) {
          throw conflict(
            `Mistral conversation tool call ${id} appeared at output index ${index} while open at output index ${indexes.get(id)}; each call keeps one output index.`,
            id,
          );
        }
        calls.set(index, id);
        indexes.set(id, index);
      } else if (current !== id) {
        throw conflict(
          `Mistral conversation output index ${index} changed from tool call ${current} to ${id}; each output index carries one call per response.`,
          current,
        );
      }
      return append(operations, id, text);
    },
    () => {
      if (status === "disposed") throw closed(status);
      for (const id of calls.values()) {
        throw conflict(
          `Mistral conversation stream ended before conversation.response.done for tool call ${id}; consume the complete SDK stream or abort it.`,
          id,
        );
      }
      status = "finished";
    },
    adapter,
    options,
    () => {
      clear();
      status = "disposed";
    },
  );
};

export { mistralChat as createStructuredStream };
