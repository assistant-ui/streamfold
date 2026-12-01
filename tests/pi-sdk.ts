import type { Api, AssistantMessageEvent, AssistantMessageEventStream, Context, Model } from "@earendil-works/pi-ai";
import { stream as piStream } from "@earendil-works/pi-ai/compat";
import { readStructured } from "streamfold";
import { createStructuredStream, pi } from "streamfold/pi";
import { readToolInputs } from "../examples/pi.mjs";

declare const event: AssistantMessageEvent;
declare const stream: AssistantMessageEventStream;
createStructuredStream().pushAll(event);
readStructured(stream, { integration: pi });

// Mirrors the Pi snippet in examples/README.md. Pi AI 1.6.0 exports `stream`
// from `/compat`, not from the package root.
declare const model: Model<Api>;
declare const context: Context;
for await (const update of readToolInputs((signal) => piStream(model, context, { signal }))) {
  const preview: [string, unknown] = [update.id, update.partialValue];
  void preview;
}
