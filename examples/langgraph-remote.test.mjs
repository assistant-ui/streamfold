import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@langchain/langgraph-sdk";
import { readStructured } from "streamfold";
import { langchain } from "streamfold/langchain";
import { readRemoteToolInputs, readToolInputs } from "./langgraph.mjs";

// Recorded from a real `@langchain/langgraph` 1.7.5 graph through
// `graph.stream(input, { streamMode: "messages" })`. Its parallel nodes `paris`
// and `tokyo` each stream one `weather` call at index 0 from a scripted chat
// model. Each message is written as `{ ...message.toDict().data, type }`, the
// conversion the SDK's own `toMessageDict` uses. No LangGraph server sent these.
const metadata = (node, task) => ({
  tags: [],
  ls_integration: "langchain_chat_model",
  langgraph_step: 1,
  langgraph_node: node,
  langgraph_triggers: [`branch:to:${node}`],
  langgraph_path: ["__pregel_pull", node],
  langgraph_checkpoint_ns: `${node}:${task}`,
  checkpoint_ns: `${node}:${task}`,
  ls_model_type: "chat",
  ls_provider: "Scripted",
  versions: { "@langchain/core": "1.4.1" },
});
const paris = metadata("paris", "2026abb6-757b-53b1-a8fb-8454a6f82f07");
const tokyo = metadata("tokyo", "6c94461b-1d3e-5ec6-92e3-c000bcae147f");
const parisMessage = "run-01a22da5-8c2e-754a-97d9-cea577464a86";
const tokyoMessage = "run-01a22da5-8c2e-754a-97d9-d3756072ea9a";
const first = (id, callId) => ({
  content: "",
  tool_call_chunks: [{ type: "tool_call_chunk", id: callId, name: "weather", index: 0, args: "" }],
  additional_kwargs: {},
  response_metadata: {},
  tool_calls: [{ name: "weather", args: {}, id: callId, type: "tool_call" }],
  invalid_tool_calls: [],
  id,
  type: "ai",
});
const fragment = (id, args) => ({
  content: "",
  tool_call_chunks: [{ type: "tool_call_chunk", index: 0, args }],
  additional_kwargs: {},
  response_metadata: {},
  tool_calls: [],
  invalid_tool_calls: [{ name: "", args, error: "Malformed args.", type: "invalid_tool_call" }],
  id,
  type: "ai",
});
const recorded = [
  [first(parisMessage, "call_paris"), paris],
  [first(tokyoMessage, "call_tokyo"), tokyo],
  [fragment(parisMessage, '{"city":"Pa'), paris],
  [fragment(tokyoMessage, '{"city":"To'), tokyo],
  [fragment(parisMessage, 'ris"}'), paris],
  [fragment(tokyoMessage, 'kyo"}'), tokyo],
];
const run = ["metadata", { run_id: "run_trip", thread_id: "thread_trip" }];
const tuples = recorded.map((tuple) => ["messages", tuple]);
const input = { messages: [{ role: "user", content: "Plan the trip." }] };

/**
 * A real SDK client whose fetch answers every request with `parts` as SSE.
 * With `hold`, the body stays open after them. Like fetch, aborting the
 * request's signal errors the body.
 */
function serve(parts, { hold = false } = {}) {
  const requests = [];
  const encoder = new TextEncoder();
  const fetch = async (url, init) => {
    const request = {
      url: String(url),
      method: init.method,
      body: JSON.parse(init.body),
      signal: init.signal,
      cancelled: false,
    };
    requests.push(request);
    const body = new ReadableStream({
      start(controller) {
        for (const [event, data] of parts)
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        if (!hold) return controller.close();
        init.signal?.addEventListener("abort", () => controller.error(init.signal.reason), {
          once: true,
        });
      },
      cancel() {
        request.cancelled = true;
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  };
  const client = new Client({ apiUrl: "http://langgraph.test", apiKey: null, callerOptions: { fetch } });
  return { client, requests };
}

const stream = (client, signal, payload = {}) =>
  client.runs.stream("thread_trip", "trip", {
    input,
    streamMode: "messages-tuple",
    signal,
    ...payload,
  });

const summary = (updates) =>
  updates.map(({ type, node, id, partialValue }) => [type, node, id, partialValue]);
const completions = (updates) =>
  updates.filter((u) => u.type === "complete").map(({ node, id, value }) => [node, id, value]);

/** The `[message, metadata]` tuples alone, dropping every other part. */
async function* messagesOnly(parts) {
  for await (const { event, data } of parts) if (event === "messages") yield data;
}

test("remote: a messages-tuple run keeps parallel nodes' index-0 calls apart through the real SDK", async () => {
  const { client, requests } = serve([run, ...tuples]);
  const updates = await Array.fromAsync(
    readRemoteToolInputs((signal) => stream(client, signal)),
  );

  assert.deepEqual(summary(updates), [
    ["start", "paris", "call_paris", undefined],
    ["start", "tokyo", "call_tokyo", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
    ["update", "tokyo", "call_tokyo", { city: "To" }],
    ["update", "paris", "call_paris", { city: "Paris" }],
    ["update", "tokyo", "call_tokyo", { city: "Tokyo" }],
    ["complete", "paris", "call_paris", { city: "Paris" }],
    ["complete", "tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
  assert.deepEqual(
    [...new Map(updates.map((u) => [u.id, u.messageId]))],
    [
      ["call_paris", parisMessage],
      ["call_tokyo", tokyoMessage],
    ],
  );
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, "http://langgraph.test/threads/thread_trip/runs/stream");
  assert.equal(request.method, "POST");
  assert.equal(request.body.stream_mode, "messages-tuple");
  assert.equal(request.body.assistant_id, "trip");

  // One langchain() reader for the whole run closes call_paris when call_tokyo
  // starts at the same index, then sends both nodes' fragments to call_tokyo,
  // where `{"city":"Pa{"city":"To` stops parsing.
  const shared = [];
  await assert.rejects(
    async () => {
      const source = (async function* () {
        for await (const [message] of messagesOnly(stream(serve([run, ...tuples]).client)))
          yield message;
      })();
      for await (const update of readStructured(source, { integration: langchain }))
        shared.push(update);
    },
    { code: "INVALID_JSON" },
  );
  assert.deepEqual(
    shared.filter((u) => u.type === "complete").map(({ id, value }) => [id, value]),
    [["call_paris", {}]],
  );
});

test("remote: subgraph parts named messages|<namespace> are read the same way", async () => {
  const { client } = serve([
    run,
    ...recorded.map((tuple) => [`messages|${tuple[1].checkpoint_ns}`, tuple]),
  ]);
  const updates = await Array.fromAsync(
    readRemoteToolInputs((signal) => stream(client, signal, { streamSubgraphs: true })),
  );
  assert.deepEqual(completions(updates), [
    ["paris", "call_paris", { city: "Paris" }],
    ["tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
});

test("remote: an error part fails the read and completes nothing", async () => {
  const failure = ["error", { error: "ValueError", message: "The trip planner failed." }];
  const { client, requests } = serve([run, ...tuples, failure]);
  const updates = [];
  await assert.rejects(
    async () => {
      for await (const update of readRemoteToolInputs((signal) => stream(client, signal)))
        updates.push(update);
    },
    (error) => {
      assert.equal(error.message, "The LangGraph run failed: ValueError: The trip planner failed.");
      assert.deepEqual(error.cause, failure[1]);
      return true;
    },
  );
  assert.deepEqual(completions(updates), []);
  assert.equal(updates.length, 6);
  assert.equal(requests[0].signal.aborted, true);

  // Passing only the messages parts on hides the error: the messages stream
  // mode completes arguments when the stream ends, so both calls complete.
  const unchecked = await Array.fromAsync(
    readToolInputs(messagesOnly(stream(serve([run, ...tuples, failure]).client))),
  );
  assert.deepEqual(completions(unchecked), [
    ["paris", "call_paris", { city: "Paris" }],
    ["tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
});

const agent = metadata("agent", "5d0f7c1e-2b9a-5c44-9e61-0a7d3f2b8c19");
const opened = ["messages", [first("run-01a22da5-8c2e-754a-97d9-e1f0c2a4b6d8", "call_1"), agent]];

// A human-in-the-loop interrupt ends with `success`. In SDK 1.17.0's
// `dist/ui/channels.js` and `dist/ui/orchestrator.js`, `interrupted` and
// `rollback` both mean the run was stopped.
for (const status of ["error", "timeout", "rollback", "interrupted"]) {
  test(`remote: an end part with status ${status} fails the read before an open call completes`, async () => {
    const end = { run_id: "run_trip", status };
    const { client, requests } = serve([run, opened, ["end", end]]);
    const updates = [];
    await assert.rejects(
      async () => {
        for await (const update of readRemoteToolInputs((signal) => stream(client, signal)))
          updates.push(update);
      },
      (error) => {
        assert.equal(error.message, `The LangGraph run run_trip ended with status \`${status}\`.`);
        assert.deepEqual(error.cause, end);
        return true;
      },
    );
    assert.deepEqual(summary(updates), [["start", "agent", "call_1", undefined]]);
    assert.equal(requests[0].signal.aborted, true);
  });
}

test("remote: an end part with status success or null data resolves", async () => {
  for (const end of [{ run_id: "run_trip", status: "success" }, null]) {
    const { client } = serve([run, opened, ["end", end]]);
    const updates = await Array.fromAsync(
      readRemoteToolInputs((signal) => stream(client, signal)),
    );
    assert.deepEqual(completions(updates), [["agent", "call_1", {}]]);
  }

  const { client } = serve([run, ...tuples, ["end", { run_id: "run_trip", status: "success" }]]);
  const updates = await Array.fromAsync(readRemoteToolInputs((signal) => stream(client, signal)));
  assert.deepEqual(completions(updates), [
    ["paris", "call_paris", { city: "Paris" }],
    ["tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
});

test("remote: the deprecated messages stream mode fails closed and names messages-tuple", async () => {
  const { client } = serve([
    run,
    ["messages/metadata", { [parisMessage]: { metadata: paris } }],
    ["messages/partial", [first(parisMessage, "call_paris")]],
  ]);
  await assert.rejects(
    Array.fromAsync(readRemoteToolInputs((signal) => stream(client, signal, { streamMode: "messages" }))),
    { name: "TypeError", message: /`messages\/metadata`.*`streamMode: "messages-tuple"`/ },
  );
});

test("remote: leaving the loop early aborts the request, which the SDK's stream alone leaves open", async () => {
  const { client, requests } = serve([run, ...tuples], { hold: true });
  for await (const update of readRemoteToolInputs((signal) => stream(client, signal))) {
    assert.equal(update.id, "call_paris");
    break;
  }
  assert.equal(requests[0].signal.aborted, true);

  const bare = serve([run, ...tuples], { hold: true });
  for await (const part of stream(bare.client, undefined)) if (part.event === "messages") break;
  assert.equal(bare.requests[0].signal, undefined);
  assert.equal(bare.requests[0].cancelled, false);
});

test("remote: aborting a pending read rejects with the reason and aborts the request", async () => {
  const { client, requests } = serve([run, ...tuples], { hold: true });
  const controller = new AbortController();
  const reason = new Error("The user closed the trip planner.");
  const updates = [];
  await assert.rejects(
    async () => {
      for await (const update of readRemoteToolInputs((signal) => stream(client, signal), {
        signal: controller.signal,
      })) {
        updates.push(update);
        if (updates.length === 6) setTimeout(() => controller.abort(reason));
      }
    },
    (error) => error === reason,
  );
  assert.deepEqual(completions(updates), []);
  assert.equal(requests[0].signal.aborted, true);

  await assert.rejects(
    Array.fromAsync(readRemoteToolInputs(() => assert.fail("No request starts."), {
      signal: AbortSignal.abort(reason),
    })),
    (error) => error === reason,
  );
});
