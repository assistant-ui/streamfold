import type { BatchStructuredStreamIntegration } from "./index.js";

/** A decoded CompletionEvent from Mistral chat.stream. */
export interface MistralChatEvent {
  readonly data: {
    readonly choices: readonly {
      readonly index: number;
      readonly finishReason: string | null;
      readonly delta: {
        readonly toolCalls?:
          | readonly {
              readonly index?: number | undefined;
              readonly id?: string | undefined;
              readonly type?: string | undefined;
              readonly function: {
                readonly name: string;
                readonly arguments: string | Readonly<Record<string, unknown>>;
              };
            }[]
          | null
          | undefined;
      };
    }[];
  };
}

/** Parse function tool inputs from one Mistral chat.stream request. */
export const mistralChat: BatchStructuredStreamIntegration<MistralChatEvent, string>;
export { mistralChat as createStructuredStream };

/** A decoded `function.call.delta` from a Mistral Conversations stream. */
export interface MistralFunctionCallDelta {
  readonly type: "function.call.delta";
  /** The SDK defaults an omitted `output_index` to 0. */
  readonly outputIndex: number;
  /** The ID a `function.result` entry answers; emitted as the update `id`. */
  readonly toolCallId: string;
  /** One fragment of the call's JSON arguments. */
  readonly arguments: string;
}

/** A decoded `conversation.response.error` from a Mistral Conversations stream. */
export interface MistralConversationResponseError {
  readonly type: "conversation.response.error";
  readonly message: string;
  readonly code: number;
}

/**
 * A decoded `ConversationEvents` frame from `client.beta.conversations.startStream`,
 * `appendStream`, or `restartStream`. Other event types, and the SDK's
 * `{ type: "UNKNOWN", raw, isUnknown: true }` fallback, match the last member.
 */
export interface MistralConversationEvent {
  readonly event?: string | undefined;
  readonly data:
    | MistralFunctionCallDelta
    | MistralConversationResponseError
    | { readonly type: string };
}

/**
 * Parse function arguments from one Mistral Conversations stream. Calls complete
 * at `conversation.response.done`; EOF before it fails with `INTEGRATION_ERROR`.
 */
export const mistralConversations: BatchStructuredStreamIntegration<MistralConversationEvent, string>;
