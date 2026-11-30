import { HumanMessage } from "@langchain/core/messages";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { Client } from "@langchain/langgraph-sdk";
import { readStructured } from "streamfold";
import { langchainStreamEvents } from "streamfold/langchain";
import { langGraphMessages, readRemoteToolInputs, readRunToolInputs, readToolInputs } from "../examples/langgraph.mjs";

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

const run = await graph.streamEvents(
  { messages: [new HumanMessage("Weather?")] },
  { version: "v3", signal: controller.signal },
);
for await (const update of readRunToolInputs(run, { signal: controller.signal })) {
  const call: [string | undefined, readonly string[] | undefined, string] = [update.node, update.namespace, update.id];
  void call;
}
for await (const message of run.messages) {
  for await (const update of readStructured(message, { integration: langchainStreamEvents })) {
    const call: [string | undefined, string] = [message.node, update.id];
    void call;
  }
}
// @ts-expect-error A v3 run is read through its `messages` handles, not `readToolInputs`.
readToolInputs(run);

const client = new Client({ apiUrl: "http://localhost:2024" });
for await (const update of readRemoteToolInputs(
  (signal) =>
    client.runs.stream("thread", "agent", {
      input: { messages: [{ role: "user", content: "Weather?" }] },
      streamMode: "messages-tuple",
      signal,
    }),
  { signal: controller.signal },
)) {
  const call: [string, string | undefined, string] = [update.messageId, update.node, update.id];
  void call;
}
readRemoteToolInputs((signal) =>
  client.runs.stream("thread", "agent", { streamMode: ["messages-tuple", "updates"], streamSubgraphs: true, signal }),
);
// @ts-expect-error Pass a function that starts the run, so the reader can abort it.
readRemoteToolInputs(client.runs.stream("thread", "agent", { streamMode: "messages-tuple" }));
