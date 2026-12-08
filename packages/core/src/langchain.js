import { createStructuredStreamPool } from "./index.js";
import { streamError } from "./internal/errors.js";
import { createIntegration } from "./internal/integration.js";

export const langchain = (pool = createStructuredStreamPool(), options) => {
  const idsByIndex = new Map();
  const emptyArguments = new Set();
  // Indexes held by a server tool call. LangChain's Anthropic integration gives
  // a `server_tool_use` block no tool call chunk, only a content block at its
  // index, and its input then arrives as chunks with that index and no id.
  const serverIndexes = new Set();

  const finishCall = (complete, id) => {
    const result = complete(id, emptyArguments.has(id) ? () => "{}" : undefined);
    emptyArguments.delete(id);
    return result;
  };

  return createIntegration(
    pool,
    (message, calls) => {
      let update;
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type !== "server_tool_use" || block.index === undefined) continue;
        // The server tool call takes the index, as a new id would.
        const id = idsByIndex.get(block.index);
        if (id !== undefined) update = finishCall(calls.complete, id);
        idsByIndex.delete(block.index);
        serverIndexes.add(block.index);
      }
      for (const chunk of message.tool_call_chunks ?? []) {
        let id = idsByIndex.get(chunk.index);
        if (chunk.id && chunk.id !== id) {
          // LangChain's concat keeps a new id at a known index as a separate
          // call, so the previous call is finished before the index moves on.
          if (id !== undefined) update = finishCall(calls.complete, id);
          id = chunk.id;
          if (chunk.index !== undefined) {
            idsByIndex.set(chunk.index, id);
            serverIndexes.delete(chunk.index);
          }
          // Chunks without an index repeat the id, so this mustn't start a
          // call that closed in this response again.
          if (!calls.has(id) && !calls.closed(id)) {
            update = calls.start(id);
            emptyArguments.add(id);
          }
        }
        if (id !== undefined && chunk.args) {
          if (chunk.args.trim() !== "") emptyArguments.delete(id);
          update = calls.push(id, chunk.args);
        } else if (id === undefined && chunk.args && !serverIndexes.has(chunk.index)) {
          calls.unmatched("Arguments delta has no matching tool call index");
        }
      }
      return update;
    },
    (complete) => {
      for (const id of idsByIndex.values()) finishCall(complete, id);
      for (const id of pool.activeIds) finishCall(complete, id);
      idsByIndex.clear();
      emptyArguments.clear();
      serverIndexes.clear();
    },
    "langchain",
    options,
    () => {
      idsByIndex.clear();
      emptyArguments.clear();
      serverIndexes.clear();
    },
  );
};

export { langchain as createStructuredStream };

const callError = (message, id, cause) =>
  streamError(
    new Error(message, cause === undefined ? undefined : { cause }),
    "INTEGRATION_ERROR",
    id === undefined ? {} : { id },
  );

const isToolBlock = (content) =>
  content?.type === "tool_call_chunk" || content?.type === "tool_call";
const isServerToolBlock = (content) =>
  content?.type === "server_tool_call_chunk" || content?.type === "server_tool_call";
// An open server tool call block. The provider runs these calls, so they are
// skipped like other non-tool blocks, including how they finish.
const SERVER_TOOL = Symbol("server tool call");

/**
 * Reads `ChatModelStreamEvent`s from `@langchain/core`: one handle from
 * LangGraph's `run.messages`, or one chat model's `streamEvents()` stream.
 */
export const langchainStreamEvents = (pool = createStructuredStreamPool(), options) => {
  // Open content blocks by index. A tool block holds its call; a server tool
  // call block is SERVER_TOOL and any other block is null, so their deltas
  // (server tool calls use `tool-call-delta` too) are not reported as unmatched.
  const blocks = new Map();
  const seenIds = new Set();
  const clear = () => {
    blocks.clear();
    seenIds.clear();
  };

  const start = ({ index, content }, calls) => {
    if (blocks.has(index)) {
      throw callError(
        `LangChain started content block ${index} while it was still open; use one reader per model call.`,
        blocks.get(index)?.id,
      );
    }
    if (!isToolBlock(content)) {
      blocks.set(index, isServerToolBlock(content) ? SERVER_TOOL : null);
      return undefined;
    }
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new Error(
        "LangChain tool block `index` must be a nonnegative integer; pass the events from `run.messages` or `model.streamEvents()`.",
      );
    }
    const { id } = content;
    if (typeof id !== "string" || id === "") {
      throw new Error(
        `LangChain tool block ${index} started without an \`id\`; the call can't be matched to its result.`,
        { cause: content },
      );
    }
    if (seenIds.has(id)) {
      throw callError(
        `LangChain tool call id ${id} is reused; use one reader per model call.`,
        id,
      );
    }
    const args = content.type === "tool_call_chunk" ? content.args : undefined;
    if (args !== undefined && typeof args !== "string") {
      throw callError(`LangChain tool call ${id} started with non-string \`args\`.`, id, content);
    }
    seenIds.add(id);
    // `snapshot` is the argument text so far, kept until the block picks a form,
    // so a `block-delta` snapshot can be checked against it.
    const block = { id, type: content.type, form: undefined, snapshot: args ?? "", hasText: false };
    blocks.set(index, block);
    if (!args) return calls.start(id);
    block.hasText = args.trim() !== "";
    return calls.start(id, args);
  };

  const push = (block, text, calls) => {
    if (text === "") return undefined;
    if (text.trim() !== "") block.hasText = true;
    return calls.push(block.id, text);
  };

  const delta = ({ index, delta }, calls) => {
    const block = blocks.get(index);
    if (block === undefined) {
      if (
        delta?.type === "tool-call-delta" ||
        (delta?.type === "block-delta" && delta.fields?.type === "tool_call_chunk")
      ) {
        calls.unmatched("Tool call delta has no open content block at its index");
      }
      return undefined;
    }
    if (block === null || block === SERVER_TOOL) return undefined;
    // A block's args arrive as appended slices or as snapshots, never both.
    if (delta?.type === "tool-call-delta") {
      if (block.form === "snapshot") {
        throw callError(
          `LangChain tool call ${block.id} mixed \`tool-call-delta\` slices with \`block-delta\` snapshots.`,
          block.id,
        );
      }
      const args = delta.args ?? "";
      if (typeof args !== "string") {
        throw callError(`LangChain tool call ${block.id} sent non-string \`args\`.`, block.id, delta);
      }
      block.form = "append";
      block.snapshot = undefined;
      return push(block, args, calls);
    }
    if (delta?.type !== "block-delta") return undefined;
    const fields = delta.fields ?? {};
    if (fields.type !== block.type) {
      throw callError(
        `LangChain block-delta changed tool call ${block.id} from ${block.type} to ${String(fields.type)}.`,
        block.id,
        delta,
      );
    }
    if (fields.id !== undefined && fields.id !== block.id) {
      throw callError(
        `LangChain block-delta changed tool call ${block.id} to id ${String(fields.id)}.`,
        block.id,
        delta,
      );
    }
    if (fields.args === undefined) return undefined;
    if (typeof fields.args !== "string") {
      throw callError(`LangChain tool call ${block.id} sent non-string \`args\`.`, block.id, delta);
    }
    if (block.form === "append") {
      throw callError(
        `LangChain tool call ${block.id} mixed \`tool-call-delta\` slices with \`block-delta\` snapshots.`,
        block.id,
      );
    }
    block.form = "snapshot";
    const seen = block.snapshot;
    // A snapshot can only extend what was already parsed; earlier text has
    // already been shown as a partial value and can't be taken back.
    if (!fields.args.startsWith(seen)) {
      throw callError(
        `LangChain block-delta rewrote earlier arguments of tool call ${block.id}; snapshots must extend the text already received.`,
        block.id,
        delta,
      );
    }
    block.snapshot = fields.args;
    return push(block, fields.args.slice(seen.length), calls);
  };

  const finish = ({ index, content }, calls) => {
    const block = blocks.get(index);
    if (block === SERVER_TOOL) {
      // A server tool call whose input was cut off, for example at
      // `max_tokens`, finishes as `invalid_tool_call`; it isn't ours to run.
      blocks.delete(index);
      return undefined;
    }
    if (content?.type === "invalid_tool_call") {
      const id = block?.id ?? content.id;
      const reason = typeof content.error === "string" && content.error !== "" ? `: ${content.error}` : "";
      throw callError(
        `LangChain finished tool call ${String(id)} as invalid_tool_call${reason}. LangChain won't run it, so its arguments are discarded.`,
        id,
        content,
      );
    }
    if (block === undefined) {
      if (content?.type === "tool_call") {
        calls.unmatched("Tool call finish has no open content block at its index", content.id);
      }
      return undefined;
    }
    blocks.delete(index);
    if (block === null) return undefined;
    if (content?.type !== "tool_call") {
      throw callError(
        `LangChain finished tool call ${block.id} as ${String(content?.type)}; expected tool_call or invalid_tool_call.`,
        block.id,
        content,
      );
    }
    if (content.id !== undefined && content.id !== block.id) {
      throw callError(
        `LangChain finished tool call ${block.id} with id ${String(content.id)}.`,
        block.id,
        content,
      );
    }
    if (block.hasText) return calls.complete(block.id);
    // No argument text streamed, so the finished call's parsed args are the
    // only record of them, as in LangGraph's events for a whole message.
    const { args } = content;
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      throw callError(
        `LangChain finished tool call ${block.id} without argument text or an \`args\` object.`,
        block.id,
        content,
      );
    }
    const text = JSON.stringify(args);
    return calls.complete(block.id, () => text);
  };

  const assertFinished = (describe, cause) => {
    for (const block of blocks.values()) {
      if (block !== null && block !== SERVER_TOOL) throw callError(describe(block.id), block.id, cause);
    }
    blocks.clear();
  };

  return createIntegration(
    pool,
    (event, calls) => {
      switch (event?.event) {
        case "content-block-start":
          return start(event, calls);
        case "content-block-delta":
          return delta(event, calls);
        case "content-block-finish":
          return finish(event, calls);
        case "message-finish":
          assertFinished(
            (id) => `LangChain message finished before content-block-finish for tool call ${id}.`,
            event,
          );
          return undefined;
        case "error":
          throw new Error(
            typeof event.message === "string" && event.message !== ""
              ? event.message
              : "LangChain chat model stream failed.",
            { cause: event },
          );
        default:
          return undefined;
      }
    },
    () =>
      assertFinished(
        (id) =>
          `LangChain stream ended before content-block-finish for tool call ${id}; consume the complete stream or abort it.`,
      ),
    "langchain-stream-events",
    options,
    clear,
  );
};
