import type {
  BatchEventStructuredStream,
  BatchStructuredStreamIntegration,
  StructuredStreamIntegrationOptions,
  StructuredStreamPool,
} from "./index.js";

export type GeminiToolCallEvent =
  | {
      readonly event_type: "error";
      readonly error?: {
        readonly code?: string | undefined;
        readonly message?: string | undefined;
      } | undefined;
    }
  | {
      readonly event_type: "step.start";
      readonly index: number;
      readonly step: {
        readonly type: string;
        readonly id: string;
        readonly arguments?: string | object | undefined;
      };
    }
  | {
      readonly event_type: "step.delta";
      readonly index: number;
      readonly delta:
        | {
            readonly type: "arguments_delta";
            readonly arguments?: string | undefined;
          }
        | {
            readonly type: "arguments";
            readonly partial_arguments: string;
          }
        | { readonly type: string };
    }
  | {
      readonly event_type: "interaction.created";
      readonly interaction?: { readonly id?: string | undefined } | undefined;
    }
  | {
      readonly event_type: "interaction.completed" | "interaction.complete";
      readonly interaction?: {
        readonly id?: string | undefined;
        readonly status?: string | null | undefined;
        readonly continuation_token?: string | undefined;
      } | undefined;
    }
  | {
      readonly event_type: "interaction.status_update";
      readonly interaction_id: string;
      readonly status: string;
    }
  | {
      readonly event_type: string;
      readonly [key: string]: unknown;
    };

export const gemini: BatchStructuredStreamIntegration<
  GeminiToolCallEvent,
  string
>;

export function createStructuredStream(
  pool?: StructuredStreamPool<string>,
  options?: StructuredStreamIntegrationOptions,
): BatchEventStructuredStream<GeminiToolCallEvent, string>;
