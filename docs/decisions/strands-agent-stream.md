# Read Strands Agents streams

## Problem

`agent.stream()` from `@strands-agents/sdk` wraps each model event in
`{ type: "modelStreamUpdateEvent", event }`. The inner events use camelCase
types such as `modelContentBlockStartEvent`, and the block stop carries no
index or ID. Feeding them to `streamfold/bedrock` produces no updates.

## Decision

Expose `strands` at `streamfold/strands` and accept both levels: the agent's
envelopes and the raw `ModelStreamEvent` objects from a model's `stream()`.
Unwrapping costs one check and lets the same integration read a model without
an `Agent`. Other agent events are ignored, except `afterModelCallEvent`.

Strands 1.27.0's `Model.streamAggregated()` tracks one tool use at a time: a
start replaces the current tool, and the next stop finishes it. Track one
current call the same way. A block that starts while a tool use is open fails,
because Strands drops the earlier input there and the adapter cannot show what
the agent will run. Require the block stop: a message stop or EOF with an open
call fails even when its input is complete JSON. Complete a tool with no input
text as `{}`, as Strands does, and leave whitespace to fail as Strands'
`JSON.parse` does.

Hooks run before the agent yields an event, so `afterModelCallEvent.retry` is
final when the adapter sees it. A failed call that is not retried fails the
read. A retried call discards the open call and lets the next attempt start.
`maxTokens` and `modelContextWindowExceeded` stops fail the read.

## Verification

Run a real `Agent` with a scripted `Model` offline: one call, sequential calls,
text after a call, raw model events, a failed stream, a retried throttle,
length stops, an unclosed block, overlapping blocks, unmatched input, and early
return and abort. Type-check the public import against the SDK's types, and
run the tests against a packed install.
