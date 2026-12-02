import { createStructuredStreamPool } from "./index.js";
import { streamError } from "./internal/errors.js";
import { createIntegration } from "./internal/integration.js";

const TOOL_BLOCK_TYPES = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

export const anthropic = (pool = createStructuredStreamPool(), options) => {
  const callsByIndex = new Map();
  // Calls whose block stopped, in model order, until the stream moves on. A
  // refusal closes the block it cuts off too, and only the next event shows it.
  const held = [];
  const completeCall = (complete, { id, initialArguments }) =>
    complete(id, initialArguments === undefined ? undefined : () => initialArguments);
  const release = (complete) => {
    let update;
    for (const call of held.splice(0)) update = completeCall(complete, call) ?? update;
    return update;
  };
  const clear = () => {
    callsByIndex.clear();
    held.length = 0;
  };

  return createIntegration(
    pool,
    (event, calls) => {
      if (event.type === "error") {
        throw new Error(event.error?.message ?? "Anthropic stream failed", { cause: event.error });
      }
      if (event.type === "message_delta") {
        if (event.delta?.stop_reason === "refusal") {
          const category = event.delta.stop_details?.category;
          throw new Error(
            `Anthropic stopped the message with stop_reason "refusal"${category ? ` (${category})` : ""}; its output is incomplete, so discard its tool calls. Configure refusal fallbacks to continue on another model.`,
            { cause: event },
          );
        }
        return release(calls.complete);
      }
      if (event.type === "content_block_start") {
        if (event.content_block.type === "fallback") {
          // Anthropic drops tool calls the refused model left before this block.
          for (const { id } of [...held, ...callsByIndex.values()]) pool.abort(id);
          clear();
          return undefined;
        }
        const released = release(calls.complete);
        if (!TOOL_BLOCK_TYPES.has(event.content_block.type)) return released;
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
        held.push(call);
      }
      return undefined;
    },
    (complete) => {
      release(complete);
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
    clear,
  );
};

export { anthropic as createStructuredStream };
