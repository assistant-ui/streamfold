import {
  BedrockRuntimeClient,
  ConverseStreamCommand,
  InvokeModelWithResponseStreamCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { readStructured } from "streamfold";
import { bedrock } from "streamfold/bedrock";
import { bedrockInvokeClaude, readToolInputs } from "../examples/bedrock-invoke-claude.mjs";

const client = new BedrockRuntimeClient({ region: "us-east-1" });
const response = await client.send(new ConverseStreamCommand({
  modelId: "fixture", messages: [{ role: "user", content: [{ text: "Weather in Paris?" }] }],
}));
if (response.stream) {
  readStructured(response.stream, { integration: bedrock });
  const stream = bedrock();
  for await (const event of response.stream) stream.pushAll(event);
  // @ts-expect-error ConverseStream events are not InvokeModel response parts.
  readStructured(response.stream, { integration: bedrockInvokeClaude });
}

const controller = new AbortController();
const invoked = await client.send(
  new InvokeModelWithResponseStreamCommand({ modelId: "fixture", body: "{}" }),
  { abortSignal: controller.signal },
);
if (invoked.body) {
  readStructured(invoked.body, { integration: bedrockInvokeClaude });
  for await (const update of readToolInputs(invoked.body, { signal: controller.signal })) {
    const id: string = update.id;
    void id;
  }
  const stream = bedrockInvokeClaude();
  for await (const part of invoked.body) stream.pushAll(part);
}
