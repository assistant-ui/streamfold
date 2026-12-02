import { readStructured } from "streamfold";
import { vercelAI } from "streamfold/vercel-ai";

/**
 * Sends messages through an AI SDK chat transport, such as
 * `DefaultChatTransport`, and yields tool input updates from the UI message
 * chunks it returns. `useChat` makes the same `sendMessages` call and consumes
 * the same stream.
 *
 * The signal goes to both the request and the read. Leaving the loop early
 * cancels the response body.
 *
 * @template {import("ai").UIMessage} UI_MESSAGE
 * @param {import("ai").ChatTransport<UI_MESSAGE>} transport
 * @param {Omit<Parameters<import("ai").ChatTransport<UI_MESSAGE>["sendMessages"]>[0], "abortSignal">} request
 * @param {{ signal?: AbortSignal | undefined }} [options]
 */
export async function* readToolInputs(transport, request, { signal } = {}) {
  signal?.throwIfAborted();
  const chunks = await transport.sendMessages({ ...request, abortSignal: signal });
  yield* readStructured(chunks, {
    integration: vercelAI,
    limits: { snapshots: "immutable" },
    signal,
  });
}
