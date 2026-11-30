import { readStructured } from "streamfold";
import { mistralConversations } from "streamfold/mistral";

/**
 * Read function arguments from one `client.beta.conversations` stream:
 * `startStream`, `appendStream`, or `restartStream`.
 *
 * @param {AsyncIterable<import("@mistralai/mistralai/models/components").ConversationEvents>} source
 * @param {{ signal?: AbortSignal }} [options]
 */
export function readToolInputs(source, options = {}) {
  return readStructured(source, {
    integration: mistralConversations,
    limits: { snapshots: "immutable" },
    ...options,
  });
}
