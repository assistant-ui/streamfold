import { HumanMessage } from "@langchain/core/messages";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { readStructured } from "streamfold";
import { langGraphMessages, readToolInputs } from "../examples/langgraph.mjs";

const graph = new StateGraph(MessagesAnnotation)
  .addNode("agent", () => ({ messages: [] }))
  .addEdge(START, "agent")
  .addEdge("agent", END)
  .compile();
const controller = new AbortController();
const stream = await graph.stream(
  { messages: [new HumanMessage("Weather?")] },
  { streamMode: "messages", signal: controller.signal },
);
for await (const update of readToolInputs(stream, { signal: controller.signal })) {
  const call: [string, string | undefined, string] = [update.messageId, update.node, update.id];
  void call;
}
readStructured(stream, { adapter: langGraphMessages });
const inputs = langGraphMessages({ snapshots: "immutable" });
for await (const [message, metadata] of stream) inputs.pushAll([message, metadata]);
const remaining: number = inputs.finish().length + inputs.size;
void remaining;
inputs.dispose();
const updates = await graph.stream({ messages: [] }, { streamMode: "updates" });
// @ts-expect-error The updates stream mode yields node outputs, not message tuples.
readToolInputs(updates);
