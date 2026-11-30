import { createStructuredStreamPool } from "./index.js";
import { streamError } from "./internal/errors.js";
import { createIntegration } from "./internal/integration.js";

export const anthropic = (pool = createStructuredStreamPool(), options) => {
  const callsByIndex = new Map();
  const completeCall = (complete, { id, initialArguments }) =>
    complete(id, initialArguments === undefined ? undefined : () => initialArguments);

  return createIntegration(
    pool,
    (event, calls) => {
      if (event.type === "error") {
        throw new Error(event.error?.message ?? "Anthropic stream failed", { cause: event.error });
      }
      if (
        event.type === "content_block_start" &&
        (event.content_block.type === "tool_use" ||
          event.content_block.type === "server_tool_use" ||
          event.content_block.type === "mcp_tool_use")
      ) {
        const open = callsByIndex.get(event.index);
        if (open !== undefined) {
          throw new Error(
            `Anthropic content_block_start reused index ${event.index} while tool call ${open.id} is open; use one integration per response and pass its events in order.`,
          );
        }
        callsByIndex.set(event.index, {
          id: event.content_block.id,
          initialArguments: JSON.stringify(event.content_block.input),
        });
        return calls.start(event.content_block.id);
      }

      const call = callsByIndex.get(event.index);
      if (call === undefined) {
        if (
          event.type === "content_block_delta" &&
          event.delta.type === "input_json_delta"
        ) {
          calls.unmatched("Arguments delta has no matching tool block index");
        }
        return undefined;
      }

      if (
        event.type === "content_block_delta" &&
        event.delta.type === "input_json_delta"
      ) {
        if (event.delta.partial_json !== "") call.initialArguments = undefined;
        return calls.push(call.id, event.delta.partial_json);
      }
      if (event.type === "content_block_stop") {
        callsByIndex.delete(event.index);
        return completeCall(calls.complete, call);
      }
      return undefined;
    },
    (complete) => {
      for (const call of callsByIndex.values()) {
        if (call.initialArguments !== undefined) {
          throw streamError(
            new Error(
              `Anthropic stream ended before content_block_stop for tool call ${call.id}; consume the complete SDK stream or abort it.`,
            ),
            "INTEGRATION_ERROR",
            { id: call.id },
          );
        }
        completeCall(complete, call);
      }
      callsByIndex.clear();
    },
    "anthropic",
    options,
    () => callsByIndex.clear(),
  );
};

export { anthropic as createStructuredStream };
