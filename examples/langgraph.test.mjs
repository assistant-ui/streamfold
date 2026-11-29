import assert from "node:assert/strict";
import test from "node:test";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessageChunk, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { END, MessagesAnnotation, START, StateGraph } from "@langchain/langgraph";
import { readStructured } from "streamfold";
import { langchain } from "streamfold/langchain";
import { langGraphMessages, readToolInputs } from "./langgraph.mjs";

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

  async *_streamResponseChunks(messages, options, runManager) {
    const prompt = messages.at(-1).content;
    this.signals.set(prompt, options.signal);
    for (const [index, [owner, value, id]] of this.steps.entries()) {
      if (owner !== prompt) continue;
      while (this.cursor !== index) await this.#nextTurn(options.signal);
      if (value instanceof Error) {
        this.#advance();
        throw value;
      }
      const chunk = new ChatGenerationChunk({
        message: new AIMessageChunk({ id, content: "", tool_call_chunks: value }),
        text: "",
      });
      // Same order as core's FakeStreamingChatModel: yield, then notify callbacks.
      yield chunk;
      await runManager?.handleLLMNewToken("", undefined, undefined, undefined, undefined, {
        chunk,
      });
      this.#advance();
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
