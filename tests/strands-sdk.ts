import { Agent, AfterModelCallEvent, BedrockModel, ModelStreamUpdateEvent } from "@strands-agents/sdk";
import { readStructured } from "streamfold";
import { createStructuredStream, strands } from "streamfold/strands";
import type { StrandsEvent, StrandsModelStreamEvent } from "streamfold/strands";

const model = new BedrockModel({ modelId: "fixture", region: "us-east-1" });
const agent = new Agent({ model, printer: false });
const controller = new AbortController();
const events = agent.stream("Weather in Paris?", { cancelSignal: controller.signal });
readStructured(events, { integration: strands, signal: controller.signal });
readStructured(model.stream([]), { integration: strands });

const stream = createStructuredStream();
for await (const event of events) {
  stream.pushAll(event);
  // The catch-all member accepts every agent event, so pin the shapes the adapter reads.
  if (event instanceof ModelStreamUpdateEvent) {
    const inner: StrandsModelStreamEvent = event.event;
    void inner;
  }
  if (event instanceof AfterModelCallEvent) {
    const after: Extract<StrandsEvent, { type: "afterModelCallEvent" }> = event;
    void after;
  }
}
