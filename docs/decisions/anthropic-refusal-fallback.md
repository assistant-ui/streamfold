# Drop Anthropic tool calls cut off by a refusal

Status: proposed, 2026-12-01.

## Problem

Newer Claude models can refuse partway through a reply. With server-side
`fallbacks` or `betaRefusalFallbackMiddleware` from `@anthropic-ai/sdk` 1.14.0,
the refused model's open blocks close, a `fallback` content block starts, and
the fallback model's events follow on the same stream. Anthropic's refusals and
fallback guide says to leave the `tool_use` blocks before the turn's final
`fallback` block out when sending the turn back, with no `tool_result` for
them, and treats a refused reply's partial output as incomplete.

The adapter completed each call at its own `content_block_stop`, so it reported
a cut-off call as complete, as `{}` when no input had arrived. A call the
middleware closed mid-JSON failed the read with `INCOMPLETE_JSON` although the
fallback model went on to answer. A `stop_reason: "refusal"` with no fallback
left completed calls in place.

## Decision

Mirror the SDK's eager tool runner (`lib/internal/BetaToolRunnerStream.js`):
hold a call whose block stopped until the stream moves on, at the next
`content_block_start` other than `fallback` or at the `message_delta` that ends
the message. EOF completes held calls as before. A `fallback` block aborts held
and open calls without an update or a diagnostic, as Strands retries and the
Mastra example discard abandoned calls. A `message_delta` with
`stop_reason: "refusal"` fails the read with `INTEGRATION_ERROR` and keeps the
event as `cause`.

The rule covers `server_tool_use` and `mcp_tool_use` as well as `tool_use`. The
middleware closes those blocks mid-JSON too, and the guide also leaves out a
server tool call without its result before the final `fallback` block. A
paired call completes when its result block starts.

The SDK's runner does not follow that rule in 1.14.0: with or without
`runToolsEagerly`, it runs a call cut off before the `fallback` block at the end
of the turn, from the input the middleware closed, and sends its `tool_result`.
The adapter follows the guide rather than that end-of-turn step.

Completions arrive one event later. A call completed before the refusal is not
retracted; the SDK's eager runner starts it at the same point.

## Acceptance and verification

Through the real SDK with the middleware and a mocked `fetch`: a refusal right
after a tool block starts, a refusal mid-JSON in a second call, a chain of two
fallbacks, a refusal without a credit token, and an exhausted chain. Plain
event fixtures cover the server-side order from Anthropic's guide, including a
fallback before any output and an open block at the boundary. Each new case
fails on the previous adapter. Existing Anthropic, tool runner, and Bedrock
InvokeModel tests pass with completions one event later. No live model request
is made.
