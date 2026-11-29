import { toAISdkStream } from "@mastra/ai-sdk";
import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { readStructured } from "streamfold";
import { mastraAgent, readToolInputs } from "../examples/mastra.mjs";

declare const model: MastraModelConfig;
const agent = new Agent({ id: "weather", name: "Weather", instructions: "Use tools.", model });
const controller = new AbortController();
for await (const update of readToolInputs(
  (signal) => agent.stream("Weather in Paris?", { abortSignal: signal }),
  { signal: controller.signal },
)) {
  const id: string = update.id;
  void id;
}

const output = await agent.stream("Weather in Paris?");
readStructured(toAISdkStream(output, { from: "agent", version: "v7" }), { integration: mastraAgent });
readStructured(toAISdkStream(output, { from: "agent" }), { integration: mastraAgent });
const stream = mastraAgent();
for await (const chunk of toAISdkStream(output, { from: "agent", version: "v7" })) stream.pushAll(chunk);
// @ts-expect-error Pass a function that starts the run, not the run's output.
readToolInputs(output);
