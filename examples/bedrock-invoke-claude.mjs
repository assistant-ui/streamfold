import { readStructured } from "streamfold";
import { anthropic } from "streamfold/anthropic";

/** @typedef {import("@aws-sdk/client-bedrock-runtime").ResponseStream} ResponseStream */

const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Each `chunk.bytes` from Claude is one Anthropic Messages stream event as JSON.
 * @param {ResponseStream} part
 */
function decodeEvent(part) {
  const bytes = part.chunk?.bytes;
  if (bytes === undefined) {
    throw new TypeError(
      "Expected a Bedrock `chunk` with `bytes`. Pass `response.body` from " +
        "`InvokeModelWithResponseStreamCommand` for a Claude model.",
      { cause: part },
    );
  }
  return JSON.parse(decoder.decode(bytes));
}

/** @type {import("streamfold").BatchStructuredStreamIntegration<ResponseStream>} */
export const bedrockInvokeClaude = (pool, options) => {
  const stream = anthropic(pool, options);
  const { push, pushAll } = stream;
  // Keep the integration instance so the managed reader can dispose its state.
  return Object.assign(stream, {
    /** @param {ResponseStream} part */
    push: (part) => push(decodeEvent(part)),
    /** @param {ResponseStream} part */
    pushAll: (part) => pushAll(decodeEvent(part)),
  });
};

/**
 * @param {AsyncIterable<ResponseStream>} body
 * @param {{ signal?: AbortSignal }} [options]
 */
export function readToolInputs(body, options = {}) {
  return readStructured(body, {
    integration: bedrockInvokeClaude,
    limits: { snapshots: "immutable" },
    ...options,
  });
}
