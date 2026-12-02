import { createStructuredStreamPool } from "../index.js";
import { createIntegration } from "./integration.js";

const openAIFields = {
  adapter: "openai-chat-completions",
  toolCalls: "tool_calls",
  finishReason: "finish_reason",
};

export const createChatCompletionsHandler = ({
  toolCalls, finishReason, unwrap, placeholderId, getFinalText,
} = openAIFields) => {
  let finalTexts;
  // Each choice keeps its open calls in start order, and the open call at each tool index.
  const choices = new Map();
  const seenIds = new Set();
  // Open calls whose arguments already hold a complete JSON value.
  const completeIds = new Set();
  const finishedChoices = new Set();
  const clear = () => {
    finalTexts?.clear();
    choices.clear();
    seenIds.clear();
    completeIds.clear();
    finishedChoices.clear();
  };
  const requireIndex = (value, name) => {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(
        `Chat Completions ${name} must be a nonnegative integer; pass decoded SDK chunks.`,
      );
    }
  };
  const isComplete = (id) => completeIds.has(id) || finalTexts?.has(id) === true;
  const hasArguments = (args) =>
    args != null && (typeof args !== "string" || args.trim() !== "");
  const complete = (calls, state, id) => {
    const finalText = finalTexts?.get(id);
    finalTexts?.delete(id);
    completeIds.delete(id);
    state.open.delete(id);
    return calls.complete(id, finalText === undefined ? undefined : () => finalText);
  };
  // A tool chunk without an index or id continues the latest open call, but only
  // when no other open call could still take argument text.
  const continueLatest = (state, tool) => {
    if (state === undefined || state.open.size === 0) return undefined;
    const name = tool.function?.name;
    if (typeof name === "string" && name.trim() !== "") {
      throw new Error(
        `Chat Completions tool call ${name} has no id or index, so it can't be told apart from an open call; send an id with the first chunk of every call.`,
      );
    }
    const open = [...state.open];
    const id = open.at(-1);
    if (open.some((other) => other !== id && !isComplete(other))) {
      throw new Error(
        `Chat Completions tool chunk has no index or id while calls ${open.join(", ")} are open; send an index or id with every tool chunk.`,
      );
    }
    return id;
  };

  return {
    accept(frame, calls) {
      const event = unwrap ? unwrap(frame) : frame;
      if (event.error != null) {
        throw event.error instanceof Error
          ? event.error
          : new Error(
              event.error.message ?? "Chat Completions request failed.",
              { cause: event.error },
            );
      }
      let update;
      for (const choice of event.choices ?? []) {
        const reason = choice[finishReason];
        if (choice.delta?.function_call != null || reason === "function_call") {
          throw new Error(
            "Chat Completions function_call is unsupported; request function tools with `tools` instead.",
          );
        }
        if (reason != null && reason !== "stop" && reason !== "tool_calls") {
          throw new Error(
            `Chat Completions ended with ${finishReason} ${reason}; retry a complete response.`,
            { cause: choice },
          );
        }
        const tools = choice.delta?.[toolCalls] ?? [];
        if (tools.length === 0 && reason == null) continue;
        requireIndex(choice.index, "choice.index");
        if (finishedChoices.has(choice.index)) {
          if (tools.length !== 0)
            throw new Error(
              "Chat Completions choice already finished; use a new integration for each request.",
            );
          continue;
        }
        let state = choices.get(choice.index);
        for (const tool of tools) {
          // Gemini's OpenAI-compatible endpoint omits `index`, and Cerebras types it
          // as nullable, so a null index means the same as an omitted one.
          const indexed = tool.index != null;
          if (indexed) requireIndex(tool.index, "tool.index");
          // `type: null` means the same as an omitted type, like a null id below.
          if (
            (tool.type != null && tool.type !== "function") ||
            tool.custom !== undefined
          ) {
            if (indexed && state?.indexes.has(tool.index))
              throw new Error(
                "Chat Completions tool type changed; preserve each tool's type and index.",
              );
            continue;
          }
          if (
            tool.function === undefined &&
            !(indexed && state?.indexes.has(tool.index)) &&
            tool.type !== "function"
          )
            continue;
          // Compatible servers send `id: null` or `id: ""` on continuation chunks.
          const toolId =
            tool.id === null || tool.id === "" || tool.id === placeholderId
              ? undefined
              : tool.id;
          let id;
          if (indexed) {
            id = state?.indexes.get(tool.index);
            if (id !== undefined && toolId !== undefined && toolId !== id) {
              // LiteLLM numbers each chunk's calls from 0 when the upstream sends no
              // index, so a new id at a used index can be the next call. Finish the
              // earlier call first, and only when its arguments are complete JSON.
              if (!isComplete(id))
                throw new Error(
                  `Chat Completions tool id changed from ${id} to ${toolId} at index ${tool.index} before ${id}'s arguments were complete; preserve each tool's id and index.`,
                );
              if (seenIds.has(toolId))
                throw new Error(
                  "Chat Completions tool id is reused; use unique IDs within a request.",
                );
              update = complete(calls, state, id);
              id = undefined;
            }
          } else if (toolId === undefined) {
            id = continueLatest(state, tool);
          } else if (state?.open.has(toolId)) {
            id = toolId;
          }
          if (!indexed && id !== undefined && isComplete(id) && hasArguments(tool.function?.arguments)) {
            throw new Error(
              `Chat Completions received argument text without an index after tool call ${id} was complete; send an index or a new id for each call.`,
            );
          }
          if (id === undefined) {
            if (typeof toolId !== "string" || toolId.length === 0) {
              throw new Error(
                "Chat Completions tool is missing its id; include the first chunk for every tool.",
              );
            }
            if (seenIds.has(toolId))
              throw new Error(
                "Chat Completions tool id is reused; use unique IDs within a request.",
              );
            id = toolId;
            seenIds.add(id);
            if (state === undefined) {
              state = { indexes: new Map(), open: new Set() };
              choices.set(choice.index, state);
            }
            state.open.add(id);
            if (indexed) state.indexes.set(tool.index, id);
            update = calls.start(id);
          }
          if (tool.function?.arguments != null) {
            if (finalTexts?.has(id))
              throw new Error(
                "Chat Completions received arguments after a final object; send the object last.",
              );
            const args = tool.function.arguments;
            const finalText = getFinalText?.(args);
            if (finalText === undefined) {
              update = calls.push(id, args);
              if (update?.complete === true) completeIds.add(id);
            } else {
              finalTexts ??= new Map();
              finalTexts.set(id, finalText);
            }
          }
        }
        if (reason != null) {
          for (const id of [...(state?.open ?? [])]) update = complete(calls, state, id);
          choices.delete(choice.index);
          finishedChoices.add(choice.index);
        }
      }
      return update;
    },
    finish() {
      if (choices.size !== 0) {
        throw new Error(
          `Chat Completions ended before ${finishReason}; consume the complete SDK stream or abort it.`,
        );
      }
      clear();
    },
    clear,
  };
};

/** Parse function tool arguments from one Chat Completions request. */
export const createChatCompletions = (pool = createStructuredStreamPool(), options, fields) => {
  const chat = createChatCompletionsHandler(fields);
  return createIntegration(pool, chat.accept, chat.finish, fields.adapter, options, chat.clear);
};

export const openAIChatCompletions = (pool, options) =>
  createChatCompletions(pool, options, openAIFields);
