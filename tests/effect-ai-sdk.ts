import { Effect, Layer, Schema, Stream } from "effect";
import { AgUi, IdGenerator, LanguageModel, Tool, Toolkit } from "effect/ai";
import { readStructured } from "streamfold";
import { agUI } from "streamfold/ag-ui";
import { readToolInputs } from "../examples/effect-ai.mjs";

declare const ModelLayer: Layer.Layer<LanguageModel.LanguageModel>;

const Weather = Tool.make("Weather", {
  parameters: Schema.Struct({ city: Schema.String }),
  success: Schema.String,
});
const WeatherToolkit = Toolkit.make(Weather);
const WeatherHandlers = WeatherToolkit.toLayer({
  Weather: ({ city }) => Effect.succeed(`Sunny in ${city}`),
});

const parts = LanguageModel.streamText({ prompt: "What's the weather in Paris?", toolkit: WeatherToolkit }).pipe(
  Stream.provide(Layer.mergeAll(ModelLayer, WeatherHandlers)),
);
const controller = new AbortController();

for await (const update of readToolInputs(parts, { signal: controller.signal })) {
  const call: [string, string] = [update.type, update.id];
  void call;
}

const events = LanguageModel.streamText({ prompt: "What's the weather in Paris?", toolkit: WeatherToolkit }).pipe(
  AgUi.fromStreamParts,
  AgUi.withRunLifecycle({ threadId: "thread_1", runId: "run_1" }),
  Stream.provide(Layer.mergeAll(ModelLayer, WeatherHandlers)),
  Stream.provideService(IdGenerator.IdGenerator, IdGenerator.defaultIdGenerator),
);
readStructured(Stream.toAsyncIterable(events), { integration: agUI });
const stream = agUI();
for await (const event of Stream.toAsyncIterable(events)) stream.pushAll(event);

// @ts-expect-error Provide the stream's services before reading it.
readToolInputs(LanguageModel.streamText({ prompt: "What's the weather in Paris?", toolkit: WeatherToolkit }));
