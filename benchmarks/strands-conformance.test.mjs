import assert from "node:assert/strict";
import test from "node:test";
import {
  Agent,
  ConstantBackoff,
  DefaultModelRetryStrategy,
  Model,
  ModelError,
  ModelThrottledError,
  tool,
} from "@strands-agents/sdk";
import { z } from "zod";
import { readStructured } from "streamfold";
import { createStructuredStream, strands } from "streamfold/strands";

// A Strands model that replays one scripted turn per model call. An Error in a
// turn is thrown from the provider stream at that point.
class ScriptedModel extends Model {
  #config = { modelId: "scripted" };
  #turns;
  closed = 0;
  signals = [];

  constructor(turns) {
    super();
    this.#turns = turns;
  }

  updateConfig(config) {
    this.#config = { ...this.#config, ...config };
  }

  getConfig() {
    return this.#config;
  }

  async *stream(_messages, options) {
    this.signals.push(options?.cancelSignal);
    const turn = this.#turns.shift();
    assert.ok(turn, "the agent made an unscripted model call");
    try {
      for (const event of turn) {
        if (event instanceof Error) throw event;
        yield event;
      }
    } finally {
      this.closed += 1;
    }
  }
}

const message = (stopReason, ...blocks) => [
  { type: "modelMessageStartEvent", role: "assistant" },
  ...blocks.flat(),
  { type: "modelMessageStopEvent", stopReason },
];
const toolStart = (toolUseId) => ({
  type: "modelContentBlockStartEvent",
  start: { type: "toolUseStart", toolUseId, name: "weather" },
});
const toolInput = (input) => ({
  type: "modelContentBlockDeltaEvent",
  delta: { type: "toolUseInputDelta", input },
});
const blockStop = { type: "modelContentBlockStopEvent" };
const toolUse = (toolUseId, ...inputs) => [toolStart(toolUseId), ...inputs.map(toolInput), blockStop];
const text = (value) => [
  { type: "modelContentBlockStartEvent" },
  { type: "modelContentBlockDeltaEvent", delta: { type: "textDelta", text: value } },
  blockStop,
];

function weatherAgent(turns, config) {
  const cities = [];
  const weather = tool({
    name: "weather",
    description: "Return the weather.",
    inputSchema: z.object({ city: z.string() }),
    callback: ({ city }) => {
      cities.push(city);
      return `Sunny in ${city}`;
    },
  });
  const model = new ScriptedModel(turns);
  const agent = new Agent({ model, tools: [weather], printer: false, ...config });
  return { agent, cities, model };
}

async function read(events, options = {}) {
  let pool;
  const updates = [];
  const diagnostics = [];
  let failure;
  try {
    for await (const update of readStructured(events, {
      limits: { snapshots: "immutable" },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      ...options,
      integration(given, integrationOptions) {
        pool = given;
        return strands(given, integrationOptions);
      },
    })) {
      updates.push(update);
    }
  } catch (error) {
    failure = error;
  }
  return { updates, diagnostics, failure, pool };
}

const lifecycle = (updates) => updates.map(({ type, id }) => [type, id]);
const completed = (updates) =>
  updates.filter((update) => update.type === "complete").map(({ id, value }) => [id, value]);
const finalText = (agent) => agent.messages.at(-1).content.map((block) => block.text).join("");

test("one call streams partial input and completes at its block stop", async () => {
  const { agent, cities } = weatherAgent([
    message("toolUse", toolUse("tooluse-1", '{"city":"Pa', 'ris"}')),
    message("endTurn", text("Sunny in Paris.")),
  ]);
  const { updates, diagnostics, failure, pool } = await read(agent.stream("Weather in Paris?"));
  assert.equal(failure, undefined);
  assert.equal(createStructuredStream, strands);
  assert.deepEqual(lifecycle(updates), [
    ["start", "tooluse-1"],
    ["update", "tooluse-1"],
    ["update", "tooluse-1"],
    ["complete", "tooluse-1"],
  ]);
  assert.deepEqual(updates[1].partialValue, { city: "Pa" });
  assert.deepEqual(updates[3].value, { city: "Paris" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(cities, ["Paris"]);
  assert.equal(finalText(agent), "Sunny in Paris.");
  assert.equal(pool.size, 0);
});

test("two sequential calls in one message complete in order", async () => {
  const { agent, cities } = weatherAgent([
    message(
      "toolUse",
      toolUse("tooluse-1", '{"city":"Paris"}'),
      toolUse("tooluse-2", '{"city":', '"Rome"}'),
    ),
    message("endTurn", text("Both sunny.")),
  ]);
  const { updates, failure } = await read(agent.stream("Weather in Paris and Rome?"));
  assert.equal(failure, undefined);
  assert.deepEqual(lifecycle(updates), [
    ["start", "tooluse-1"],
    ["update", "tooluse-1"],
    ["complete", "tooluse-1"],
    ["start", "tooluse-2"],
    ["update", "tooluse-2"],
    ["update", "tooluse-2"],
    ["complete", "tooluse-2"],
  ]);
  assert.deepEqual(completed(updates), [
    ["tooluse-1", { city: "Paris" }],
    ["tooluse-2", { city: "Rome" }],
  ]);
  assert.deepEqual(cities.toSorted(), ["Paris", "Rome"]);
});

test("text after a tool call and in the next model call produces no updates", async () => {
  const { agent, cities } = weatherAgent([
    message("toolUse", toolUse("tooluse-1", '{"city":"Paris"}'), text("Checking Paris.")),
    message("endTurn", text("Sunny in Paris.")),
  ]);
  const { updates, diagnostics, failure } = await read(agent.stream("Weather in Paris?"));
  assert.equal(failure, undefined);
  assert.deepEqual(lifecycle(updates), [
    ["start", "tooluse-1"],
    ["update", "tooluse-1"],
    ["complete", "tooluse-1"],
  ]);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(cities, ["Paris"]);
  assert.equal(finalText(agent), "Sunny in Paris.");
});

test("raw model events from model.stream() parse the same way", async () => {
  const model = new ScriptedModel([message("toolUse", toolUse("tooluse-1", '{"city":"Pa', 'ris"}'))]);
  const { updates, failure } = await read(model.stream([]));
  assert.equal(failure, undefined);
  assert.deepEqual(completed(updates), [["tooluse-1", { city: "Paris" }]]);
});

test("a failed model stream fails the reader and discards the open call", async () => {
  const { agent, cities, model } = weatherAgent([
    [
      { type: "modelMessageStartEvent", role: "assistant" },
      toolStart("tooluse-1"),
      toolInput('{"city":"Pa'),
      new Error("connection reset"),
    ],
  ]);
  const { updates, diagnostics, failure, pool } = await read(agent.stream("Weather in Paris?"));
  assert.deepEqual(lifecycle(updates), [
    ["start", "tooluse-1"],
    ["update", "tooluse-1"],
  ]);
  assert.deepEqual(updates[1].partialValue, { city: "Pa" });
  assert.equal(failure.code, "INTEGRATION_ERROR");
  assert.equal(failure.adapter, "strands");
  assert.equal(failure.eventType, "afterModelCallEvent");
  assert.equal(failure.message, "connection reset");
  assert.ok(failure.cause instanceof ModelError);
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    ["STREAM_ERROR"],
  );
  assert.equal(pool.size, 0);
  assert.equal(model.closed, 1);
  assert.deepEqual(cities, []);
});

test("a retried model call discards the failed attempt's open call", async () => {
  const { agent, cities } = weatherAgent(
    [
      [
        { type: "modelMessageStartEvent", role: "assistant" },
        toolStart("tooluse-1"),
        toolInput('{"city":"Pa'),
        new ModelThrottledError("slow down"),
      ],
      message("toolUse", toolUse("tooluse-2", '{"city":"Paris"}')),
      message("endTurn", text("Sunny in Paris.")),
    ],
    { retryStrategy: new DefaultModelRetryStrategy({ backoff: new ConstantBackoff({ delayMs: 0 }) }) },
  );
  const { updates, failure, pool } = await read(agent.stream("Weather in Paris?"));
  assert.equal(failure, undefined);
  assert.deepEqual(lifecycle(updates), [
    ["start", "tooluse-1"],
    ["update", "tooluse-1"],
    ["start", "tooluse-2"],
    ["update", "tooluse-2"],
    ["complete", "tooluse-2"],
  ]);
  assert.deepEqual(cities, ["Paris"]);
  assert.equal(pool.size, 0);
});

for (const stopReason of ["maxTokens", "modelContextWindowExceeded"]) {
  test(`a ${stopReason} stop fails the reader after earlier completions`, async () => {
    const { agent, cities } = weatherAgent([message(stopReason, toolUse("tooluse-1", '{"city":"Paris"}'))]);
    const { updates, failure, pool } = await read(agent.stream("Weather in Paris?"));
    assert.deepEqual(completed(updates), [["tooluse-1", { city: "Paris" }]]);
    assert.equal(failure.code, "INTEGRATION_ERROR");
    assert.equal(failure.message, `Strands model stopped with ${stopReason}`);
    assert.equal(failure.cause.stopReason, stopReason);
    assert.equal(pool.size, 0);
    assert.deepEqual(cities, []);
  });
}

test("a message stop with an open call fails with that call's id", async () => {
  const { agent } = weatherAgent([
    [
      { type: "modelMessageStartEvent", role: "assistant" },
      toolStart("tooluse-1"),
      toolInput('{"city":"Paris"}'),
      { type: "modelMessageStopEvent", stopReason: "toolUse" },
    ],
    message("endTurn", text("Done.")),
  ]);
  const { updates, failure, pool } = await read(agent.stream("Weather in Paris?"));
  assert.deepEqual(completed(updates), []);
  assert.equal(failure.code, "INTEGRATION_ERROR");
  assert.equal(failure.id, "tooluse-1");
  assert.match(failure.message, /modelContentBlockStopEvent/);
  assert.equal(pool.size, 0);
});

test("a block that starts while a tool use is open fails instead of dropping input", async () => {
  // Strands 1.27.0 keeps one tool block at a time and runs only the second call here.
  const { agent, cities } = weatherAgent([
    message(
      "toolUse",
      toolStart("tooluse-1"),
      toolInput('{"city":"Paris"}'),
      toolStart("tooluse-2"),
      toolInput('{"city":"Rome"}'),
      blockStop,
      blockStop,
    ),
    message("endTurn", text("Done.")),
  ]);
  const { updates, failure, pool } = await read(agent.stream("Weather in Paris and Rome?"));
  assert.deepEqual(completed(updates), []);
  assert.equal(failure.code, "INTEGRATION_ERROR");
  assert.equal(failure.id, "tooluse-1");
  assert.match(failure.message, /tooluse-2/);
  assert.equal(pool.size, 0);
  assert.deepEqual(cities, []);
});

test("tool input outside a tool block reports an unmatched event", async () => {
  const model = new ScriptedModel([
    message("endTurn", [{ type: "modelContentBlockStartEvent" }, toolInput("{}"), blockStop]),
  ]);
  const { updates, diagnostics, failure } = await read(model.stream([]));
  assert.equal(failure, undefined);
  assert.deepEqual(updates, []);
  assert.deepEqual(
    diagnostics.map(({ code, adapter, eventType }) => [code, adapter, eventType]),
    [
      ["UNMATCHED_TOOL_EVENT", "strands", "modelContentBlockDeltaEvent"],
      ["NO_TOOL_EVENTS", "strands", undefined],
    ],
  );
});

for (const mode of ["return", "abort"]) {
  test(`early ${mode} closes the agent stream and releases the open call`, async () => {
    const { agent, cities, model } = weatherAgent([
      [
        { type: "modelMessageStartEvent", role: "assistant" },
        toolStart("tooluse-1"),
        toolInput('{"city":"Pa'),
        toolInput('ris"}'),
        blockStop,
        { type: "modelMessageStopEvent", stopReason: "toolUse" },
      ],
      message("endTurn", text("Recovered.")),
    ]);
    const controller = new AbortController();
    let pool;
    // Strands cancels the provider request only through its own cancelSignal.
    const events = agent.stream("Weather in Paris?", { cancelSignal: controller.signal });
    const reader = readStructured(events, {
      signal: controller.signal,
      integration(given, options) {
        pool = given;
        return strands(given, options);
      },
    });
    assert.equal((await reader.next()).value.type, "start");
    assert.equal(pool.size, 1);
    if (mode === "abort") {
      const reason = new Error("stop preview");
      controller.abort(reason);
      await assert.rejects(reader.next(), (error) => error === reason);
      assert.equal(model.signals[0].aborted, true);
    } else {
      assert.deepEqual(await reader.return(), { done: true, value: undefined });
    }
    assert.equal(pool.size, 0);
    assert.deepEqual(await events.next(), { done: true, value: undefined });
    assert.deepEqual(cities, []);
    // The agent released its invocation lock, so it accepts the next request.
    const result = await agent.invoke("Try again.");
    assert.equal(result.stopReason, "endTurn");
  });
}
