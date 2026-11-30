# Finalize Mistral Conversations calls at response done

Status: proposed for the unreleased adapter, 2026-11-30.

## Problem and scope

`client.beta.conversations.startStream`, `appendStream`, and `restartStream`
in `@mistralai/mistralai` 3.4.0 yield `{ event, data }` frames decoded by
`ConversationEvents$inboundSchema`. Function arguments arrive as
`function.call.delta` events with `outputIndex`, `toolCallId`, `name`, `id`,
and an `arguments` fragment. `mistralChat` reads `frame.data.choices`, so
these frames gave no updates, only `NO_TOOL_EVENTS`.

The SDK's `SSETypes` has no function-call end event. A response ends with
`conversation.response.done` or `conversation.response.error`. An event that
fails its schema becomes `{ type: "UNKNOWN", raw, isUnknown: true }`, and an
omitted `output_index` defaults to 0.

## Decision

Add `mistralConversations` to `streamfold/mistral`, built on
`createIntegration`. The first delta at an output index starts that call with
`toolCallId` as its ID; later deltas at that index append.

A call can't be finalized before `conversation.response.done`. Parallel calls
interleave by output index, so a delta at another index doesn't close a call,
and closed JSON doesn't either. Calls complete at `conversation.response.done`
in start order. EOF before it fails with `INTEGRATION_ERROR`, as Mistral chat
does without a `finishReason`.

Every delta names its own call, so a delta that can't be routed to exactly
one call fails instead of emitting `UNMATCHED_TOOL_EVENT`. Dropping it could
leave a call's JSON valid but wrong. That covers a missing ID, an invalid
index, a changed or reused ID, a delta after done, and the SDK's `UNKNOWN`
fallback for a delta. The fallback's `raw.type` is read only to recognize
done and error events and such deltas; arguments are never read from `raw`.

The factory validates its pool and options at creation, and the integration
rejects `pushAll` after `finish()` or disposal, following the custom adapter
contract.

## Verification

Feed local SSE bodies through the pinned SDK's three stream methods. Cover
interleaved parallel calls, the `UNKNOWN` fallback, an omitted `output_index`,
error events, EOF before done, and a stalled read cancelled by abort.
Type-check the SDK's return types against the subpath. No provider access or
recorded Mistral response is used.
