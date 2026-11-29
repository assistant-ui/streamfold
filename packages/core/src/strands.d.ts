import type {
  BatchEventStructuredStream,
  BatchStructuredStreamIntegration,
  StructuredStreamIntegrationOptions,
  StructuredStreamPool,
} from "./index.js";

/** Structural subset of Strands' `ModelStreamEvent` union, as `model.stream()` yields it. */
export type StrandsModelStreamEvent =
  | {
      readonly type: "modelContentBlockStartEvent";
      readonly start?: { readonly type: "toolUseStart"; readonly toolUseId: string } | undefined;
    }
  | {
      readonly type: "modelContentBlockDeltaEvent";
      readonly delta:
        | { readonly type: "toolUseInputDelta"; readonly input: string }
        | { readonly type: "textDelta" | "reasoningContentDelta" | "citationsDelta" };
    }
  | { readonly type: "modelContentBlockStopEvent" }
  | { readonly type: "modelMessageStopEvent"; readonly stopReason: string }
  | { readonly type: "modelMessageStartEvent" | "modelMetadataEvent" | "modelRedactionEvent" };

/** Strands model events, or any `AgentStreamEvent` from `agent.stream()`. */
export type StrandsEvent =
  | StrandsModelStreamEvent
  | { readonly type: "modelStreamUpdateEvent"; readonly event: StrandsModelStreamEvent }
  | {
      readonly type: "afterModelCallEvent";
      readonly error?: Error | undefined;
      readonly retry?: boolean | undefined;
    }
  | { readonly type: string };

export const strands: BatchStructuredStreamIntegration<StrandsEvent, string>;

export function createStructuredStream(
  pool?: StructuredStreamPool<string>,
  options?: StructuredStreamIntegrationOptions,
): BatchEventStructuredStream<StrandsEvent, string>;
