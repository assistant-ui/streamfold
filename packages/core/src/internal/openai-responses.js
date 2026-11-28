import { append } from "./integration.js";

// Remote MCP calls share the function-call argument lifecycle: the model's
// `arguments.done` event completes them. The MCP server runs the tool after
// that, so `response.mcp_call.completed` and `.failed` report the tool's
// outcome, not the arguments, and are ignored like Anthropic MCP tool results.
// An MCP call still open at `response.output_item.done` completes from the
// item's final `arguments`; after `arguments.done` that event is a duplicate.
const argumentItems = new Set(["function_call", "mcp_call"]);

export const acceptOpenAIResponse = (event, calls) => {
  if (event.type === "error" || event.type === "response.failed") {
    const failure = event.type === "error" ? event.error ?? event : event.response?.error;
    throw failure instanceof Error ? failure : new Error(
      failure?.message ?? "OpenAI response failed", { cause: failure },
    );
  }
  if (event.type === "response.incomplete") {
    const details = event.response?.incomplete_details;
    if (details?.reason === "steered") return undefined;
    throw new Error(
      `OpenAI response incomplete${details?.reason ? `: ${details.reason}` : ""}`,
      { cause: details },
    );
  }
  if (event.type === "response.output_item.added") {
    if (!argumentItems.has(event.item.type)) return undefined;
    return calls.start(event.item.id);
  }
  if (
    event.type === "response.function_call_arguments.delta" ||
    event.type === "response.mcp_call_arguments.delta"
  ) {
    return append(calls, event.item_id, event.delta);
  }
  if (
    event.type === "response.function_call_arguments.done" ||
    event.type === "response.mcp_call_arguments.done"
  ) {
    return calls.complete(event.item_id, () => event.arguments);
  }
  if (event.type === "response.output_item.done" && event.item?.type === "mcp_call") {
    return calls.complete(event.item.id, () => event.item.arguments);
  }
  return undefined;
};
