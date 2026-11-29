import assert from "node:assert/strict";
import test from "node:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { readStructured } from "streamfold";
import { langchain, langchainStreamEvents } from "streamfold/langchain";
import { langGraphMessages, readRunToolInputs, readToolInputs } from "./langgraph.mjs";

/**
 * Streams scripted tool call chunks through LangGraph's real callbacks. Each
 * step names the prompt of the model call that emits it, so parallel nodes
 * interleave in a fixed order. An Error step fails that model call.
 */
class ScriptedChatModel extends BaseChatModel {
  cursor = 0;
  turn = Promise.withResolvers();
  signals = new Map();

  constructor(steps) {
    super({});
    this.steps = steps;
  }

  _llmType() {
    return "scripted";
  }

  async _generate() {
    throw new Error("The scripted model only streams.");
  }

  /** Yields this prompt's steps in script order, waiting out other prompts' turns. */
  async *turns(messages, options) {
    const prompt = messages.at(-1).content;
    this.signals.set(prompt, options.signal);
    for (const [index, [owner, value, id]] of this.steps.entries()) {
      if (owner !== prompt) continue;
      while (this.cursor !== index) await this.#nextTurn(options.signal);
      if (value instanceof Error) {
        this.#advance();
        throw value;
      }
      yield [value, id];
      this.#advance();
    }
  }

  async *_streamResponseChunks(messages, options, runManager) {
    for await (const [value, id] of this.turns(messages, options)) {
      const chunk = new ChatGenerationChunk({
        message: new AIMessageChunk({ id, content: "", tool_call_chunks: value }),
        text: "",
      });
      // Same order as core's FakeStreamingChatModel: yield, then notify callbacks.
      yield chunk;
      await runManager?.handleLLMNewToken("", undefined, undefined, undefined, undefined, {
        chunk,
      });
    }
  }

  #advance() {
    this.cursor += 1;
    const { resolve } = this.turn;
    this.turn = Promise.withResolvers();
    resolve();
  }

  #nextTurn(signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      this.turn.promise.then(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      });
    });
  }
}

/** Every node runs in the first step and calls the model once per prompt, concurrently. */
function parallelGraph(model, nodes) {
  let builder = new StateGraph(MessagesAnnotation);
  for (const [name, prompts] of Object.entries(nodes)) {
    builder = builder
      .addNode(name, async () => ({
        messages: await Promise.all(
          prompts.map((prompt) => model.invoke([new HumanMessage(prompt)])),
        ),
      }))
      .addEdge(START, name)
      .addEdge(name, END);
  }
  return builder.compile();
}

const input = { messages: [new HumanMessage("Plan the trip.")] };

const start = (id, name, index = 0) => ({ type: "tool_call_chunk", id, name, index, args: "" });
const args = (text, index = 0) => ({ type: "tool_call_chunk", index, args: text });

function read(stream) {
  const run = { updates: [], session: undefined, done: undefined };
  run.done = (async () => {
    for await (const update of readStructured(stream, {
      adapter: (options) => (run.session = langGraphMessages(options)),
      limits: { snapshots: "immutable" },
    }))
      run.updates.push(update);
  })();
  return run;
}

const summary = (updates) =>
  updates.map(({ type, node, id, partialValue }) => [type, node, id, partialValue]);
const completions = (updates) =>
  updates.filter((u) => u.type === "complete").map(({ node, id, value }) => [node, id, value]);

test("one shared langchain() reader swaps parallel index-0 calls; one per message ID does not", async () => {
  const steps = [
    ["paris", [start("call_paris", "weather")]],
    ["clock", [start("call_clock", "current_time")]],
    ["paris", [args('{"city":"Pa')]],
    ["paris", [args('ris"}')]],
  ];
  const nodes = { paris: ["paris"], clock: ["clock"] };

  const shared = await parallelGraph(new ScriptedChatModel(steps), nodes).stream(input, {
    streamMode: "messages",
  });
  async function* messagesOnly() {
    for await (const [message] of shared) yield message;
  }
  const sharedUpdates = await Array.fromAsync(
    readStructured(messagesOnly(), { integration: langchain }),
  );
  // Starting call_clock closed call_paris as a no-argument call, and the next
  // id-less index-0 fragment went to call_clock. Nothing failed.
  assert.deepEqual(
    sharedUpdates.filter((u) => u.type === "complete").map(({ id, value }) => [id, value]),
    [
      ["call_paris", {}],
      ["call_clock", { city: "Paris" }],
    ],
  );

  const split = read(
    await parallelGraph(new ScriptedChatModel(steps), nodes).stream(input, {
      streamMode: "messages",
    }),
  );
  await split.done;
  assert.deepEqual(completions(split.updates), [
    ["paris", "call_paris", { city: "Paris" }],
    ["clock", "call_clock", {}],
  ]);
  assert.equal(split.session.size, 0);
});

test("parallel nodes stream interleaved index-0 calls into separate readers", async () => {
  const steps = [
    ["paris", [start("call_paris", "weather")]],
    ["tokyo", [start("call_tokyo", "weather")]],
    ["paris", [args('{"city":"Pa')]],
    ["tokyo", [args('{"city":"To')]],
    ["paris", [args('ris"}')]],
    ["tokyo", [args('kyo"}')]],
  ];
  const nodes = { paris: ["paris"], tokyo: ["tokyo"] };
  const stream = async () =>
    parallelGraph(new ScriptedChatModel(steps), nodes).stream(input, { streamMode: "messages" });
  const run = read(await stream());
  await run.done;

  assert.deepEqual(summary(await Array.fromAsync(readToolInputs(await stream()))), summary(run.updates));
  assert.deepEqual(summary(run.updates), [
    ["start", "paris", "call_paris", undefined],
    ["start", "tokyo", "call_tokyo", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
    ["update", "tokyo", "call_tokyo", { city: "To" }],
    ["update", "paris", "call_paris", { city: "Paris" }],
    ["update", "tokyo", "call_tokyo", { city: "Tokyo" }],
    ["complete", "paris", "call_paris", { city: "Paris" }],
    ["complete", "tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
  const messageIds = new Map(run.updates.map((u) => [u.id, u.messageId]));
  assert.match(messageIds.get("call_paris"), /^run-/);
  assert.match(messageIds.get("call_tokyo"), /^run-/);
  assert.notEqual(messageIds.get("call_paris"), messageIds.get("call_tokyo"));
  assert.equal(run.session.size, 0);
});

test("a node that makes two tool calls in one message keeps both in one reader", async () => {
  // The provider sets the message ID on the first chunk only; LangGraph reuses
  // it for the rest of the model call.
  const model = new ScriptedChatModel([
    ["trip", [start("call_paris", "weather", 0)], "msg_trip"],
    ["clock", [start("call_clock", "current_time", 0)]],
    ["trip", [start("call_tokyo", "weather", 1)]],
    ["trip", [args('{"city":"Pa', 0), args('{"city":"To', 1)]],
    ["clock", [args('{"zone":"UTC"}')]],
    ["trip", [args('kyo"}', 1)]],
    ["trip", [args('ris"}', 0)]],
  ]);
  const stream = await parallelGraph(model, { trip: ["trip"], clock: ["clock"] }).stream(input, {
    streamMode: "messages",
  });
  const run = read(stream);
  await run.done;

  assert.deepEqual(
    [...new Set(run.updates.filter((u) => u.node === "trip").map((u) => u.messageId))],
    ["msg_trip"],
  );
  assert.deepEqual(completions(run.updates), [
    ["trip", "call_paris", { city: "Paris" }],
    ["trip", "call_tokyo", { city: "Tokyo" }],
    ["clock", "call_clock", { zone: "UTC" }],
  ]);
  assert.equal(run.session.size, 0);
});

test("parallel nodes stay apart when the provider repeats a message ID", async () => {
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")], "chatcmpl-7"],
    ["tokyo", [start("call_tokyo", "weather")], "chatcmpl-7"],
    ["paris", [args('{"city":"Paris"}')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
  ]);
  const stream = await parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] }).stream(input, {
    streamMode: "messages",
  });
  const run = read(stream);
  await run.done;

  assert.deepEqual([...new Set(run.updates.map((u) => u.messageId))], ["chatcmpl-7"]);
  assert.deepEqual(completions(run.updates), [
    ["paris", "call_paris", { city: "Paris" }],
    ["tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
  assert.equal(run.session.size, 0);
});

test("two model calls in one node share its node name and namespace, not its message ID", async () => {
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")]],
    ["tokyo", [start("call_tokyo", "weather")]],
    ["paris", [args('{"city":"Paris"}')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
  ]);
  const stream = await parallelGraph(model, { both: ["paris", "tokyo"] }).stream(input, {
    streamMode: "messages",
  });
  const tuples = [];
  async function* record() {
    for await (const tuple of stream) {
      tuples.push(tuple);
      yield tuple;
    }
  }
  const run = read(record());
  await run.done;

  const keys = (pick) => new Set(tuples.map(pick));
  assert.equal(keys(([, metadata]) => metadata.langgraph_node).size, 1);
  assert.equal(keys(([, metadata]) => metadata.checkpoint_ns).size, 1);
  assert.equal(keys(([, metadata]) => metadata.langgraph_checkpoint_ns).size, 1);
  assert.equal(keys(([message]) => message.id).size, 2);
  assert.deepEqual(completions(run.updates), [
    ["both", "call_paris", { city: "Paris" }],
    ["both", "call_tokyo", { city: "Tokyo" }],
  ]);
  assert.equal(run.session.size, 0);
});

// No model call owns the "blocked" step, so steps after it wait until aborted.
const blocked = ["blocked", []];

test("a node that fails mid-call rejects the read, completes nothing, and stops its sibling", async () => {
  const failure = new Error("paris model failed");
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")]],
    ["tokyo", [start("call_tokyo", "weather")]],
    ["paris", [args('{"city":"Pa')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
    ["paris", failure],
    blocked,
    ["tokyo", [args(" ")]],
  ]);
  const stream = await parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] }).stream(input, {
    streamMode: "messages",
  });
  const run = read(stream);
  await assert.rejects(run.done, (error) => error === failure);

  assert.deepEqual(summary(run.updates), [
    ["start", "paris", "call_paris", undefined],
    ["start", "tokyo", "call_tokyo", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
    ["update", "tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
  // LangGraph aborted the tokyo call while it was still streaming.
  assert.equal(model.signals.get("tokyo").aborted, true);
  assert.equal(run.session.size, 0);
});

test("aborting a pending read cancels the graph run and releases every parser", async () => {
  const controller = new AbortController();
  const reason = new Error("stop preview");
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather"), args('{"city":"Pa')]],
    ["tokyo", [start("call_tokyo", "weather")]],
    blocked,
    ["paris", [args('ris"}')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
  ]);
  const stream = await parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] }).stream(input, {
    streamMode: "messages",
    signal: controller.signal,
  });
  let session;
  const reader = readStructured(stream, {
    adapter: (options) => (session = langGraphMessages(options)),
    limits: { snapshots: "immutable" },
    signal: controller.signal,
  });
  const updates = [];
  for (let i = 0; i < 3; i++) updates.push((await reader.next()).value);
  assert.deepEqual(summary(updates), [
    ["start", "paris", "call_paris", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
    ["start", "tokyo", "call_tokyo", undefined],
  ]);
  assert.equal(session.size, 2);

  // Both model calls are waiting for their next chunk.
  const pending = reader.next();
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(model.signals.get("paris").aborted, true);
  assert.equal(model.signals.get("tokyo").aborted, true);
  assert.equal(session.size, 0);
});

test("leaving the loop early cancels the graph run and releases every parser", async () => {
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather"), args('{"city":"Pa')]],
    blocked,
    ["paris", [args('ris"}')]],
  ]);
  const stream = await parallelGraph(model, { paris: ["paris"] }).stream(input, {
    streamMode: "messages",
  });
  let session;
  for await (const update of readStructured(stream, {
    adapter: (options) => (session = langGraphMessages(options)),
  })) {
    assert.equal(update.type, "start");
    assert.equal(model.signals.get("paris").aborted, false);
    break;
  }
  assert.equal(model.signals.get("paris").aborted, true);
  assert.equal(session.size, 0);
});

test("a manual loop reads the messages half of a multi-mode stream", async () => {
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")]],
    ["tokyo", [start("call_tokyo", "weather")]],
    ["paris", [args('{"city":"Paris"}')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
  ]);
  const stream = await parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] }).stream(input, {
    streamMode: ["messages", "updates"],
  });
  const inputs = langGraphMessages({ snapshots: "immutable" });
  const updates = [];
  const modes = new Set();
  try {
    for await (const [mode, payload] of stream) {
      modes.add(mode);
      if (mode === "messages") updates.push(...inputs.pushAll(payload));
    }
    updates.push(...inputs.finish());
  } finally {
    inputs.dispose();
  }
  assert.deepEqual([...modes].sort(), ["messages", "updates"]);
  assert.deepEqual(completions(updates), [
    ["paris", "call_paris", { city: "Paris" }],
    ["tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
  assert.deepEqual(inputs.finish(), []);
  assert.equal(inputs.size, 0);
});

test("messages without tool call chunks are ignored and a missing message ID fails closed", () => {
  const inputs = langGraphMessages();
  const metadata = { langgraph_node: "agent" };
  assert.deepEqual(inputs.pushAll([new AIMessageChunk({ id: "text", content: "Hi" }), metadata]), []);
  assert.deepEqual(
    inputs.pushAll([new ToolMessage({ content: "Sunny", tool_call_id: "call_paris" }), metadata]),
    [],
  );
  assert.equal(
    inputs.pushAll([
      new AIMessageChunk({ id: "msg", content: "", tool_call_chunks: [start("call_paris", "weather")] }),
      metadata,
    ])[0].type,
    "start",
  );
  assert.equal(inputs.size, 1);

  const anonymous = new AIMessageChunk({ content: "", tool_call_chunks: [args("{}")] });
  assert.throws(() => inputs.pushAll([anonymous, metadata]), /has no `id`/);
  assert.equal(inputs.size, 0);
  assert.throws(() => inputs.finish(), /has no `id`/);
});

// streamEvents(input, { version: "v3" }): one `run.messages` handle per model call.

/**
 * Emits each step's `ChatModelStreamEvent`s itself, as a provider with native
 * content-block events does, instead of chunks for core to convert.
 */
class ScriptedEventModel extends ScriptedChatModel {
  async *_streamChatModelEvents(messages, options) {
    for await (const [events] of this.turns(messages, options)) yield* events;
  }
}

const v3 = (graph, options = {}) => graph.streamEvents(input, { version: "v3", ...options });

const toolStart = (index, id) => ({
  event: "content-block-start",
  index,
  content: { type: "tool_call_chunk", id, name: "weather", args: "" },
});
const slice = (index, text) => ({
  event: "content-block-delta",
  index,
  delta: { type: "tool-call-delta", args: text },
});
const snapshot = (index, text) => ({
  event: "content-block-delta",
  index,
  delta: { type: "block-delta", fields: { type: "tool_call_chunk", args: text } },
});
const toolFinish = (index, id, value) => ({
  event: "content-block-finish",
  index,
  content: { type: "tool_call", id, name: "weather", args: value },
});

/** `readRunToolInputs` with each model call's pool and events recorded. */
function readRun(run, options = {}) {
  const result = { updates: [], pools: [], events: [], done: undefined };
  const integration = (pool, integrationOptions) => {
    result.pools.push(pool);
    const reader = langchainStreamEvents(pool, integrationOptions);
    const { pushAll } = reader;
    return Object.assign(reader, {
      pushAll(event) {
        result.events.push(event);
        return pushAll(event);
      },
    });
  };
  result.reader = readRunToolInputs(run, { ...options, integration });
  result.done = (async () => {
    for await (const update of result.reader) result.updates.push(update);
  })();
  return result;
}
const activeParsers = (pools) => pools.reduce((size, pool) => size + pool.size, 0);
const lifecycle = (updates) =>
  updates.map(({ type, node, id, partialValue, value }) => [
    type,
    node,
    id,
    type === "complete" ? value : partialValue,
  ]);

test("v3: langchain() reads nothing from a model call handle; langchainStreamEvents() reads its fragments", async () => {
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")]],
    ["paris", [args('{"city":"Pa')]],
    ["paris", [args('ris"}')]],
  ]);
  const run = await v3(parallelGraph(model, { paris: ["paris"] }));
  const handles = await Array.fromAsync(run.messages);
  assert.equal(handles.length, 1);
  const [message] = handles;
  assert.equal(message.node, "paris");
  // Core 1.4.1 turns the model's chunks into appended slices.
  assert.deepEqual(
    (await Array.fromAsync(message)).map((event) => event.delta?.type ?? event.event),
    ["message-start", "content-block-start", "tool-call-delta", "tool-call-delta", "content-block-finish", "message-finish"],
  );

  const diagnostics = [];
  assert.deepEqual(
    await Array.fromAsync(
      readStructured(message, { integration: langchain, onDiagnostic: (d) => diagnostics.push(d.code) }),
    ),
    [],
  );
  assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);

  const updates = await Array.fromAsync(
    readStructured(message, { integration: langchainStreamEvents, limits: { snapshots: "immutable" } }),
  );
  assert.deepEqual(lifecycle(updates), [
    ["start", undefined, "call_paris", undefined],
    ["update", undefined, "call_paris", { city: "Pa" }],
    ["update", undefined, "call_paris", { city: "Paris" }],
    ["complete", undefined, "call_paris", { city: "Paris" }],
  ]);
  assert.deepEqual((await run.output).messages.at(-1).tool_calls.map((call) => call.args), [{ city: "Paris" }]);
});

test("v3: two calls interleaved in one model call share its handle", async () => {
  const model = new ScriptedChatModel([
    ["trip", [start("call_paris", "weather", 0)]],
    ["trip", [start("call_tokyo", "weather", 1)]],
    ["trip", [args('{"city":"Pa', 0), args('{"city":"To', 1)]],
    ["trip", [args('kyo"}', 1)]],
    ["trip", [args('ris"}', 0)]],
  ]);
  const run = readRun(await v3(parallelGraph(model, { trip: ["trip"] })));
  await run.done;

  assert.equal(run.pools.length, 1);
  assert.deepEqual(lifecycle(run.updates), [
    ["start", "trip", "call_paris", undefined],
    ["start", "trip", "call_tokyo", undefined],
    ["update", "trip", "call_paris", { city: "Pa" }],
    ["update", "trip", "call_tokyo", { city: "To" }],
    ["update", "trip", "call_tokyo", { city: "Tokyo" }],
    ["update", "trip", "call_paris", { city: "Paris" }],
    ["complete", "trip", "call_paris", { city: "Paris" }],
    ["complete", "trip", "call_tokyo", { city: "Tokyo" }],
  ]);
  assert.equal(activeParsers(run.pools), 0);
});

test("v3: parallel nodes stream index-0 calls through separate handles at the same time", async () => {
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")]],
    ["tokyo", [start("call_tokyo", "weather")]],
    ["paris", [args('{"city":"Pa')]],
    ["tokyo", [args('{"city":"To')]],
    ["paris", [args('ris"}')]],
    ["tokyo", [args('kyo"}')]],
  ]);
  const run = readRun(await v3(parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] })));
  await run.done;

  assert.equal(run.pools.length, 2);
  const byCall = (id) => lifecycle(run.updates.filter((u) => u.id === id));
  assert.deepEqual(byCall("call_paris"), [
    ["start", "paris", "call_paris", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
    ["update", "paris", "call_paris", { city: "Paris" }],
    ["complete", "paris", "call_paris", { city: "Paris" }],
  ]);
  assert.deepEqual(byCall("call_tokyo"), [
    ["start", "tokyo", "call_tokyo", undefined],
    ["update", "tokyo", "call_tokyo", { city: "To" }],
    ["update", "tokyo", "call_tokyo", { city: "Tokyo" }],
    ["complete", "tokyo", "call_tokyo", { city: "Tokyo" }],
  ]);
  // Read one after the other, tokyo would wait until paris completed.
  const position = (type, id) => run.updates.findIndex((u) => u.type === type && u.id === id);
  assert.ok(position("start", "call_tokyo") < position("complete", "call_paris"));
  const namespaces = new Map(run.updates.map((u) => [u.id, u.namespace]));
  assert.match(namespaces.get("call_paris")[0], /^paris:/);
  assert.match(namespaces.get("call_tokyo")[0], /^tokyo:/);
  assert.equal(activeParsers(run.pools), 0);
});

test("v3: snapshot deltas append what they add and fail closed when they rewrite", async () => {
  const model = new ScriptedEventModel([
    ["paris", [{ event: "message-start" }, toolStart(0, "call_paris")]],
    ["paris", [snapshot(0, '{"city":"Pa')]],
    ["paris", [snapshot(0, '{"city":"Pa')]],
    ["paris", [snapshot(0, '{"city":"Paris"}'), toolFinish(0, "call_paris", { city: "Paris" })]],
    ["paris", [{ event: "message-finish", reason: "tool_use" }]],
  ]);
  const run = readRun(await v3(parallelGraph(model, { paris: ["paris"] })));
  await run.done;
  assert.deepEqual(
    run.events.map((event) => event.delta?.type ?? event.event),
    ["message-start", "content-block-start", "block-delta", "block-delta", "block-delta", "content-block-finish", "message-finish"],
  );
  assert.deepEqual(lifecycle(run.updates), [
    ["start", "paris", "call_paris", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
    ["update", "paris", "call_paris", { city: "Paris" }],
    ["complete", "paris", "call_paris", { city: "Paris" }],
  ]);
  assert.equal(run.updates.at(-1).text, '{"city":"Paris"}');

  const rewrite = new ScriptedEventModel([
    ["paris", [{ event: "message-start" }, toolStart(0, "call_paris"), snapshot(0, '{"city":"Pa')]],
    ["paris", [snapshot(0, '{"city":"Lyon"}'), toolFinish(0, "call_paris", { city: "Lyon" })]],
    ["paris", [{ event: "message-finish", reason: "tool_use" }]],
  ]);
  const graphRun = await v3(parallelGraph(rewrite, { paris: ["paris"] }));
  const failed = readRun(graphRun);
  await assert.rejects(failed.done, {
    code: "INTEGRATION_ERROR",
    id: "call_paris",
    message: /rewrote earlier arguments of tool call call_paris/,
  });
  assert.deepEqual(lifecycle(failed.updates), [
    ["start", "paris", "call_paris", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
  ]);
  assert.equal(activeParsers(failed.pools), 0);
  // LangChain merges the snapshot, so its message no longer matches the preview.
  assert.deepEqual((await graphRun.output).messages.at(-1).tool_calls.map((call) => call.args), [{ city: "Lyon" }]);
});

test("v3: an invalid_tool_call from core fails the read and discards the sibling node's call", async () => {
  const controller = new AbortController();
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")]],
    ["tokyo", [start("call_tokyo", "weather")]],
    ["paris", [args('{"city":')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
    blocked,
    ["tokyo", [args(" ")]],
  ]);
  const graphRun = await v3(parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] }), {
    signal: controller.signal,
  });
  const run = readRun(graphRun, { signal: controller.signal });
  await assert.rejects(run.done, (error) => {
    assert.equal(error.code, "INTEGRATION_ERROR");
    assert.equal(error.id, "call_paris");
    assert.match(error.message, /call_paris as invalid_tool_call: Failed to parse tool call arguments as JSON/);
    assert.deepEqual(error.cause, {
      type: "invalid_tool_call",
      id: "call_paris",
      name: "weather",
      args: '{"city":',
      error: "Failed to parse tool call arguments as JSON",
    });
    return true;
  });
  assert.equal(run.updates.some((u) => u.type === "complete"), false);
  assert.equal(activeParsers(run.pools), 0);
  // The reader doesn't own the run; the tokyo model call waits until the signal stops it.
  assert.equal(model.signals.get("tokyo").aborted, false);
  controller.abort();
  await assert.rejects(graphRun.output);
  assert.equal(model.signals.get("tokyo").aborted, true);
});

test("v3: core 1.4.1 finishes a no-argument call as invalid_tool_call, and the read fails with it", async () => {
  const model = new ScriptedChatModel([["clock", [start("call_clock", "current_time")]]]);
  const graphRun = await v3(parallelGraph(model, { clock: ["clock"] }));
  const run = readRun(graphRun);
  await assert.rejects(run.done, { code: "INTEGRATION_ERROR", id: "call_clock", message: /invalid_tool_call/ });
  // LangChain leaves it out of tool_calls too, so the graph would not run it.
  const message = (await graphRun.output).messages.at(-1);
  assert.deepEqual(message.tool_calls, []);
  assert.deepEqual(message.content.map((block) => [block.type, block.args]), [["invalid_tool_call", ""]]);
  assert.equal(activeParsers(run.pools), 0);
});

test("v3: an error event mid-call fails the read with the provider's message", async () => {
  const error = { event: "error", message: "Overloaded", code: "overloaded_error" };
  const model = new ScriptedEventModel([
    ["paris", [{ event: "message-start" }, toolStart(0, "call_paris"), slice(0, '{"city":"Pa')]],
    ["paris", [error]],
  ]);
  const run = readRun(await v3(parallelGraph(model, { paris: ["paris"] })));
  await assert.rejects(run.done, (failure) => {
    assert.equal(failure.message, "Overloaded");
    assert.equal(failure.code, "INTEGRATION_ERROR");
    assert.equal(failure.eventType, "error");
    // LangGraph adds the model run's ID to each event it forwards.
    const { run_id: runId, ...cause } = failure.cause;
    assert.deepEqual(cause, error);
    assert.equal(typeof runId, "string");
    return true;
  });
  assert.deepEqual(lifecycle(run.updates), [
    ["start", "paris", "call_paris", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
  ]);
  assert.equal(activeParsers(run.pools), 0);
});

test("v3: a model that throws mid-call rejects the read with its error and stops its sibling", async () => {
  const failure = new Error("paris model failed");
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather")]],
    ["tokyo", [start("call_tokyo", "weather")]],
    ["paris", [args('{"city":"Pa')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
    ["paris", failure],
    blocked,
    ["tokyo", [args(" ")]],
  ]);
  const run = readRun(await v3(parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] })));
  await assert.rejects(run.done, (error) => error === failure);
  assert.equal(run.updates.some((u) => u.type === "complete"), false);
  // LangGraph aborted the tokyo call while it was still streaming.
  assert.equal(model.signals.get("tokyo").aborted, true);
  assert.equal(activeParsers(run.pools), 0);
});

test("v3: aborting a pending read cancels the graph run and releases every parser", async () => {
  const controller = new AbortController();
  const reason = new Error("stop preview");
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather"), args('{"city":"Pa')]],
    ["tokyo", [start("call_tokyo", "weather")]],
    blocked,
    ["paris", [args('ris"}')]],
    ["tokyo", [args('{"city":"Tokyo"}')]],
  ]);
  const graphRun = await v3(parallelGraph(model, { paris: ["paris"], tokyo: ["tokyo"] }), {
    signal: controller.signal,
  });
  const pools = [];
  const reader = readRunToolInputs(graphRun, {
    signal: controller.signal,
    integration: (pool, options) => (pools.push(pool), langchainStreamEvents(pool, options)),
  });
  const updates = [];
  for (let i = 0; i < 3; i++) updates.push((await reader.next()).value);
  assert.deepEqual(lifecycle(updates), [
    ["start", "paris", "call_paris", undefined],
    ["update", "paris", "call_paris", { city: "Pa" }],
    ["start", "tokyo", "call_tokyo", undefined],
  ]);
  assert.equal(activeParsers(pools), 2);

  // Both model calls are waiting for their next chunk.
  const pending = reader.next();
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.equal(model.signals.get("paris").aborted, true);
  assert.equal(model.signals.get("tokyo").aborted, true);
  assert.equal(activeParsers(pools), 0);
  await assert.rejects(graphRun.output, (error) => error === reason);
});

test("v3: leaving the loop early releases every parser; only the streamEvents signal stops the run", async () => {
  const controller = new AbortController();
  const model = new ScriptedChatModel([
    ["paris", [start("call_paris", "weather"), args('{"city":"Pa')]],
    blocked,
    ["paris", [args('ris"}')]],
  ]);
  const graphRun = await v3(parallelGraph(model, { paris: ["paris"] }), { signal: controller.signal });
  const pools = [];
  try {
    for await (const update of readRunToolInputs(graphRun, {
      signal: controller.signal,
      integration: (pool, options) => (pools.push(pool), langchainStreamEvents(pool, options)),
    })) {
      assert.equal(update.type, "start");
      break;
    }
    assert.equal(activeParsers(pools), 0);
    // LangGraph 1.7.5's run.abort() doesn't reach the graph.
    graphRun.abort(new Error("ignored"));
    assert.equal(model.signals.get("paris").aborted, false);
  } finally {
    controller.abort();
  }
  assert.equal(model.signals.get("paris").aborted, true);
  await assert.rejects(graphRun.output);
});

test("v3: a model that doesn't stream completes tool_call blocks from their args; tool_calls alone yield nothing", async () => {
  class WholeMessageModel extends BaseChatModel {
    constructor(message) {
      super({});
      this.message = message;
    }
    _llmType() {
      return "whole";
    }
    async _generate() {
      return { generations: [{ text: "", message: this.message }] };
    }
  }
  const call = { id: "call_paris", name: "weather", args: { city: "Paris" } };
  const graph = (message) => parallelGraph(new WholeMessageModel(message), { paris: ["paris"] });

  const blocks = readRun(await v3(graph(new AIMessage({ content: [{ type: "tool_call", ...call }] }))));
  await blocks.done;
  // LangGraph replays the whole message as a start and a finish with no deltas.
  assert.deepEqual(
    blocks.events.map((event) => `${event.event}${event.content ? `:${event.content.type}` : ""}`),
    ["message-start", "content-block-start:tool_call_chunk", "content-block-finish:tool_call", "message-finish"],
  );
  assert.deepEqual(lifecycle(blocks.updates), [
    ["start", "paris", "call_paris", undefined],
    ["complete", "paris", "call_paris", { city: "Paris" }],
  ]);

  const fieldOnly = readRun(await v3(graph(new AIMessage({ content: "", tool_calls: [call] }))));
  await fieldOnly.done;
  assert.deepEqual(fieldOnly.events.map((event) => event.event), ["message-start", "message-finish"]);
  assert.deepEqual(fieldOnly.updates, []);
});

const toolMessage = (id, chunks) => [
  new AIMessageChunk({ id, content: "", tool_call_chunks: chunks }),
  { langgraph_node: "agent" },
];

test("a finished reader finishes once and rejects later messages", () => {
  const inputs = langGraphMessages();
  inputs.pushAll(toolMessage("msg_paris", [start("call_paris", "weather")]));
  inputs.pushAll(toolMessage("msg_paris", [args('{"city":"Paris"}')]));
  assert.deepEqual(
    inputs.finish().map(({ type, id, value }) => [type, id, value]),
    [["complete", "call_paris", { city: "Paris" }]],
  );
  assert.deepEqual(inputs.finish(), []);
  assert.throws(
    () => inputs.pushAll(toolMessage("msg_tokyo", [start("call_tokyo", "weather")])),
    /reader was finished; call `langGraphMessages\(\)` for a new one/,
  );
  assert.equal(inputs.size, 0);
  inputs.dispose();
  assert.deepEqual(inputs.finish(), []);
});

test("a disposed reader rejects messages and finish, and disposing twice is safe", () => {
  const inputs = langGraphMessages();
  inputs.pushAll(toolMessage("msg_paris", [start("call_paris", "weather"), args('{"city":"Pa')]));
  assert.equal(inputs.size, 1);
  inputs.dispose();
  inputs.dispose();
  assert.equal(inputs.size, 0);
  const disposed = /reader was disposed; call `langGraphMessages\(\)` for a new one/;
  assert.throws(
    () => inputs.pushAll(toolMessage("msg_tokyo", [start("call_tokyo", "weather")])),
    disposed,
  );
  assert.throws(() => inputs.finish(), disposed);
  assert.equal(inputs.size, 0);

  const unused = langGraphMessages();
  unused.dispose();
  assert.throws(() => unused.pushAll(toolMessage("msg", [])), disposed);
});

test("invalid options throw when the reader is created, even for a text-only stream", async () => {
  for (const [options, ErrorClass] of [
    [{ maxBytes: 0 }, RangeError],
    [{ maxActiveStreams: "8" }, RangeError],
    [{ snapshots: "frozen" }, TypeError],
    [null, TypeError],
  ]) {
    assert.throws(() => langGraphMessages(options), (error) => {
      assert.ok(error instanceof ErrorClass);
      assert.equal(error.code, "INVALID_OPTIONS");
      return true;
    });
  }
  const textOnly = [[new AIMessageChunk({ id: "msg", content: "Sunny" }), { langgraph_node: "agent" }]];
  await assert.rejects(
    Array.fromAsync(readStructured(textOnly, { adapter: langGraphMessages, limits: { maxBytes: 0 } })),
    { code: "INVALID_OPTIONS", message: /maxBytes must be an integer between 1 and 4294967295 \(received 0\)/ },
  );

  // Valid limits still reach each model call's pool.
  const limited = langGraphMessages({ maxBytes: 2 });
  assert.throws(
    () => limited.pushAll(toolMessage("msg", [start("call_paris", "weather"), args("true")])),
    { code: "MAX_BYTES_EXCEEDED" },
  );
});
