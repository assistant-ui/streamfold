import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Layer, Schema, Stream } from "effect";
import { AgUi, AiError, IdGenerator, LanguageModel, Tool, Toolkit } from "effect/ai";
import { readStructured } from "streamfold";
import { agUI } from "streamfold/ag-ui";
import { readToolInputs } from "./effect-ai.mjs";

// Encoded `LanguageModel` stream parts, as a provider package would emit them.
const usage = { inputTokens: { total: 12 }, outputTokens: { total: 24 } };
const paramsStart = (id, name = "Weather") => ({ type: "tool-params-start", id, name });
const paramsDelta = (id, delta) => ({ type: "tool-params-delta", id, delta });
const paramsEnd = (id) => ({ type: "tool-params-end", id });
const toolCall = (id, params, name = "Weather") => ({ type: "tool-call", id, name, params });
const finish = (reason) => ({ type: "finish", reason, usage });
const text = (value) => [
  { type: "text-start", id: "text" },
  { type: "text-delta", id: "text", delta: value },
  { type: "text-end", id: "text" },
];
// One streamed call: its fragments, the close, and the provider's parsed params.
const call = (id, fragments) => [
  paramsStart(id),
  ...fragments.map((fragment) => paramsDelta(id, fragment)),
  paramsEnd(id),
  toolCall(id, JSON.parse(fragments.join(""))),
];
// A weather call cut off after its first fragment, followed by `rest`.
const openCall = (...rest) => [paramsStart("call_weather"), paramsDelta("call_weather", '{"city":"Pa'), ...rest];
const providerError = () =>
  new AiError.AiError({
    module: "MockProvider",
    method: "streamText",
    reason: new AiError.InternalProviderError({ description: "upstream reset" }),
  });

// Holds the model stream open until the stream is interrupted.
const STALL = Symbol("stall");

/**
 * A `LanguageModel` built with `LanguageModel.make`, the constructor provider
 * packages use, that answers each request with the next script of encoded
 * parts. STALL keeps the stream open, and an AiError fails it.
 */
function scriptedModel(scripts) {
  const requests = [];
  const layer = Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: () => Effect.die(new Error("Only streamText is scripted.")),
      streamText: ({ tools }) => {
        const script = scripts[requests.length];
        if (script === undefined) return Stream.die(new Error(`No script for request ${requests.length + 1}.`));
        const request = { tools: tools.map(({ name }) => name), finalized: false };
        requests.push(request);
        const last = script.at(-1);
        const failure = last instanceof AiError.AiError;
        const parts = Stream.fromIterable(last === STALL || failure ? script.slice(0, -1) : script);
        const rest = last === STALL ? Stream.never : failure ? Stream.fail(last) : Stream.empty;
        return Stream.concat(parts, rest).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              request.finalized = true;
            }),
          ),
        );
      },
    }),
  );
  return { layer, requests };
}

const Weather = Tool.make("Weather", {
  description: "Get the weather for a city.",
  parameters: Schema.Struct({ city: Schema.String, units: Schema.optional(Schema.String) }),
  success: Schema.String,
});
const WeatherToolkit = Toolkit.make(Weather);

// `LanguageModel.streamText` with the weather toolkit, its handler, and the model provided.
function weatherRun(model, executed = []) {
  const handlers = WeatherToolkit.toLayer({
    Weather: (params) =>
      Effect.sync(() => {
        executed.push(params);
        return `Sunny in ${params.city}`;
      }),
  });
  return LanguageModel.streamText({ prompt: "Weather in San Francisco?", toolkit: WeatherToolkit }).pipe(
    Stream.provide(Layer.mergeAll(model.layer, handlers)),
  );
}

const summary = (updates) => updates.map(({ type, id, partialValue }) => [type, id, partialValue]);
const collect = async (updates, into = []) => {
  for await (const update of updates) into.push(update);
  return into;
};

test("one call in fragments shows partial input before its JSON closes", async () => {
  const fragments = ['{"city":"San', " Fran", 'cisco","units":"cel', 'sius"}'];
  const model = scriptedModel([[...text("Checking."), ...call("call_weather", fragments), finish("tool-calls")]]);
  const executed = [];

  const updates = await collect(readToolInputs(weatherRun(model, executed)));

  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "San" }],
    ["update", "call_weather", { city: "San Fran" }],
    ["update", "call_weather", { city: "San Francisco", units: "cel" }],
    ["update", "call_weather", { city: "San Francisco", units: "celsius" }],
    ["complete", "call_weather", { city: "San Francisco", units: "celsius" }],
  ]);
  assert.ok(Object.isFrozen(updates[2].partialValue));
  // The toolkit's handler ran once, after the call closed.
  assert.deepEqual(executed, [{ city: "San Francisco", units: "celsius" }]);
  assert.deepEqual(model.requests[0].tools, ["Weather"]);
  assert.ok(model.requests[0].finalized);
});

test("fromStreamParts turns the parts into AG-UI tool call events", async () => {
  const model = scriptedModel([
    [...text("Checking."), ...call("call_weather", ['{"city":"Pa', 'ris"}']), finish("tool-calls")],
  ]);
  const events = weatherRun(model).pipe(
    AgUi.fromStreamParts,
    Stream.provideService(IdGenerator.IdGenerator, IdGenerator.defaultIdGenerator),
  );

  const types = (await Effect.runPromise(Stream.runCollect(events))).map(({ type }) => type);

  assert.deepEqual(types, [
    "STEP_STARTED",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_END",
    "TOOL_CALL_START",
    "TOOL_CALL_ARGS",
    "TOOL_CALL_ARGS",
    "TOOL_CALL_END",
    "TOOL_CALL_RESULT",
    "STEP_FINISHED",
  ]);
});

test("two interleaved calls keep their own input", async () => {
  const model = scriptedModel([
    [
      paramsStart("call_paris"),
      paramsStart("call_lima"),
      paramsDelta("call_paris", '{"city":"Pa'),
      paramsDelta("call_lima", '{"city":"Li'),
      paramsDelta("call_paris", 'ris"}'),
      paramsDelta("call_lima", 'ma"}'),
      paramsEnd("call_paris"),
      paramsEnd("call_lima"),
      toolCall("call_paris", { city: "Paris" }),
      toolCall("call_lima", { city: "Lima" }),
      finish("tool-calls"),
    ],
  ]);
  const executed = [];

  const updates = await collect(readToolInputs(weatherRun(model, executed)));

  assert.deepEqual(summary(updates), [
    ["start", "call_paris", undefined],
    ["start", "call_lima", undefined],
    ["update", "call_paris", { city: "Pa" }],
    ["update", "call_lima", { city: "Li" }],
    ["update", "call_paris", { city: "Paris" }],
    ["update", "call_lima", { city: "Lima" }],
    ["complete", "call_paris", { city: "Paris" }],
    ["complete", "call_lima", { city: "Lima" }],
  ]);
  assert.deepEqual(executed, [{ city: "Paris" }, { city: "Lima" }]);
});

test("a provider that sends whole tool calls yields one update per call", async () => {
  const model = scriptedModel([[toolCall("call_oslo", { city: "Oslo" }), finish("tool-calls")]]);

  const updates = await collect(readToolInputs(weatherRun(model)));

  assert.deepEqual(summary(updates), [
    ["start", "call_oslo", undefined],
    ["update", "call_oslo", { city: "Oslo" }],
    ["complete", "call_oslo", { city: "Oslo" }],
  ]);
});

test("a stream that fails mid-call rejects the read with the original error", async () => {
  const failure = providerError();
  const model = scriptedModel([openCall(failure)]);
  const updates = [];

  await assert.rejects(collect(readToolInputs(weatherRun(model)), updates), (error) => error === failure);
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "Pa" }],
  ]);
});

test("an error part fails the read with fromStreamParts' generic message", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  const model = scriptedModel([openCall({ type: "error", error: "upstream reset" })]);
  const updates = [];

  await assert.rejects(collect(readToolInputs(weatherRun(model)), updates), (error) => {
    assert.equal(error.code, "INTEGRATION_ERROR");
    assert.equal(error.message, "The model reported an error.");
    return true;
  });
  assert.equal(updates.at(-1).type, "update");
  // The provider's error only reaches Effect's logger.
  assert.ok(logged.mock.calls.some(({ arguments: args }) => args.includes("upstream reset")));
});

test("a call cut off by a length finish fails with INCOMPLETE_JSON", async () => {
  const model = scriptedModel([openCall(finish("length"))]);

  await assert.rejects(collect(readToolInputs(weatherRun(model))), { code: "INCOMPLETE_JSON" });
});

test("complete input that fails the tool's schema completes, then the read rejects", async () => {
  const model = scriptedModel([[...call("call_weather", ['{"town":"Oslo"}']), finish("tool-calls")]]);
  const executed = [];
  const updates = [];

  await assert.rejects(collect(readToolInputs(weatherRun(model, executed)), updates), (error) => {
    assert.ok(error instanceof AiError.AiError);
    assert.equal(error.reason._tag, "ToolParameterValidationError");
    return true;
  });
  // The JSON closed before Effect decoded it with the tool's parameters schema.
  assert.deepEqual(summary(updates).at(-1), ["complete", "call_weather", { town: "Oslo" }]);
  assert.deepEqual(executed, []);
});

test("withRunLifecycle events also read with agUI, but failures lose their details", async (t) => {
  const logged = t.mock.method(console, "log", () => {});
  const run = (model) =>
    weatherRun(model).pipe(
      AgUi.fromStreamParts,
      AgUi.withRunLifecycle({ threadId: "thread_weather", runId: "run_1" }),
      Stream.provideService(IdGenerator.IdGenerator, IdGenerator.defaultIdGenerator),
    );
  const read = (model) =>
    readStructured(Stream.toAsyncIterable(run(model)), { integration: agUI, limits: { snapshots: "immutable" } });

  const whole = scriptedModel([[...call("call_weather", ['{"city":"Pa', 'ris"}']), finish("tool-calls")]]);
  const updates = await collect(read(whole));
  assert.deepEqual(summary(updates).at(-1), ["complete", "call_weather", { city: "Paris" }]);

  const failure = providerError();
  const failed = [];
  await assert.rejects(
    collect(read(scriptedModel([openCall(failure)])), failed),
    (error) => {
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.message, "The agent run failed.");
      return true;
    },
  );
  // RUN_ERROR comes without closing the open call, so nothing completes.
  assert.deepEqual(summary(failed).at(-1), ["update", "call_weather", { city: "Pa" }]);
  // withRunLifecycle logs the cause and sends RUN_ERROR with a fixed message.
  assert.ok(logged.mock.calls.length > 0);

  // On a normal end it closes the open call itself, which then fails to parse.
  const cut = () => scriptedModel([openCall(finish("length"))]);
  const events = await Effect.runPromise(Stream.runCollect(run(cut())));
  assert.deepEqual(
    events.map(({ type }) => type).slice(-4),
    ["TOOL_CALL_ARGS", "STEP_FINISHED", "TOOL_CALL_END", "RUN_FINISHED"],
  );
  await assert.rejects(collect(read(cut())), { code: "INCOMPLETE_JSON" });
});

test("leaving the loop early interrupts the model stream", async () => {
  const model = scriptedModel([openCall(STALL)]);

  for await (const update of readToolInputs(weatherRun(model))) {
    if (update.type === "update") break;
  }

  assert.ok(model.requests[0].finalized);
});

test("an abort during a pending read rejects with its reason and interrupts the stream", async () => {
  const model = scriptedModel([openCall(STALL)]);
  const controller = new AbortController();
  const reason = new Error("user stopped the run");
  const updates = [];

  await assert.rejects(
    (async () => {
      for await (const update of readToolInputs(weatherRun(model), { signal: controller.signal })) {
        updates.push(update);
        if (update.type === "update") setTimeout(() => controller.abort(reason));
      }
    })(),
    (error) => error === reason,
  );
  assert.deepEqual(summary(updates), [
    ["start", "call_weather", undefined],
    ["update", "call_weather", { city: "Pa" }],
  ]);
  assert.ok(model.requests[0].finalized);
});

test("an already aborted signal never starts the model stream", async () => {
  const model = scriptedModel([[...call("call_weather", ['{"city":"Paris"}']), finish("tool-calls")]]);
  const reason = new Error("already stopped");

  await assert.rejects(
    collect(readToolInputs(weatherRun(model), { signal: AbortSignal.abort(reason) })),
    (error) => error === reason,
  );
  assert.equal(model.requests.length, 0);
});
