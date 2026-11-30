import assert from "node:assert/strict";
import test from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { betaTool } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { readStructured } from "streamfold";
import { anthropic } from "streamfold/anthropic";
import { readToolInputs } from "./anthropic-tool-runner.mjs";

const messageStart = (id) => ({
  type: "message_start",
  message: {
    id,
    type: "message",
    role: "assistant",
    content: [],
    model: "fixture",
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 0 },
  },
});
const messageEnd = (stopReason) => [
  { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 8 } },
  { type: "message_stop" },
];
const toolTurn = [
  messageStart("msg_tool"),
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "toolu_weather", name: "weather", input: {} },
  },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":"Pa' } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'ris"}' } },
  { type: "content_block_stop", index: 0 },
  ...messageEnd("tool_use"),
];
const textTurn = [
  messageStart("msg_text"),
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Sunny in Paris." } },
  { type: "content_block_stop", index: 0 },
  ...messageEnd("end_turn"),
];

/**
 * A real client whose fetch answers each request with the next turn as SSE.
 * A turn written as `{ events, hold: true }` stays open after its events. Like
 * fetch, aborting the request's signal errors the body.
 */
function serve(...turns) {
  const requests = [];
  const encoder = new TextEncoder();
  const fetch = async (url, init) => {
    const request = { url: String(url), body: JSON.parse(init.body), signal: init.signal };
    requests.push(request);
    const turn = turns.shift();
    assert.ok(turn, "The runner sent more requests than the test expects.");
    const { events, hold = false } = Array.isArray(turn) ? { events: turn } : turn;
    const body = new ReadableStream({
      start(controller) {
        for (const event of events)
          controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        if (!hold) return controller.close();
        init.signal?.addEventListener("abort", () => controller.error(init.signal.reason), {
          once: true,
        });
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  };
  return { client: new Anthropic({ apiKey: "fixture", maxRetries: 0, fetch }), requests };
}

function weatherRunner(client, options) {
  const runs = [];
  const weather = betaTool({
    name: "weather",
    description: "Return the example forecast for a city.",
    inputSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    run: async (input) => {
      runs.push(input);
      return `Sunny in ${input.city}`;
    },
  });
  const runner = client.beta.messages.toolRunner(
    {
      model: "fixture",
      max_tokens: 256,
      messages: [{ role: "user", content: "What's the weather in Paris?" }],
      tools: [weather],
      stream: true,
    },
    options,
  );
  return { runner, runs };
}

const summary = (updates) =>
  updates.map(({ turn, type, id, partialValue, value }) => [
    turn,
    type,
    id,
    type === "complete" ? value : partialValue,
  ]);

test("tool runner: turn 1 previews the tool input, turn 2 has no tool call, and the tool runs once", async () => {
  const { client, requests } = serve(toolTurn, textTurn);
  const { runner, runs } = weatherRunner(client);
  const updates = await Array.fromAsync(readToolInputs(runner));

  assert.deepEqual(summary(updates), [
    [1, "start", "toolu_weather", undefined],
    [1, "update", "toolu_weather", { city: "Pa" }],
    [1, "update", "toolu_weather", { city: "Paris" }],
    [1, "complete", "toolu_weather", { city: "Paris" }],
  ]);
  assert.deepEqual(runs, [{ city: "Paris" }]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body.messages.at(-1), {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_weather", content: "Sunny in Paris" }],
  });
  assert.deepEqual((await runner.done()).content, [{ type: "text", text: "Sunny in Paris." }]);
});

test("tool runner: one reader for the runner itself reads no tool input", async () => {
  const { client } = serve(toolTurn, textTurn);
  const { runner, runs } = weatherRunner(client);
  const diagnostics = [];
  const updates = await Array.fromAsync(
    readStructured(runner, {
      integration: anthropic,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.code),
    }),
  );

  // The runner yields message streams, not stream events, so nothing matches.
  // The runner still finished both turns and ran the tool.
  assert.deepEqual(updates, []);
  assert.deepEqual(diagnostics, ["NO_TOOL_EVENTS"]);
  assert.deepEqual(runs, [{ city: "Paris" }]);
});

test("tool runner: leaving the loop early aborts the request and runs no tool", async () => {
  const { client, requests } = serve({ events: toolTurn.slice(0, 3), hold: true });
  const { runner, runs } = weatherRunner(client);
  for await (const update of readToolInputs(runner)) {
    assert.equal(update.type, "start");
    break;
  }

  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, true);
  assert.deepEqual(runs, []);
});

test("tool runner: aborting a pending read rejects with the reason and runs no tool", async () => {
  const { client, requests } = serve({ events: toolTurn.slice(0, 3), hold: true });
  const controller = new AbortController();
  const { runner, runs } = weatherRunner(client, { signal: controller.signal });
  const reason = new Error("The user closed the chat.");
  const updates = [];
  await assert.rejects(
    async () => {
      for await (const update of readToolInputs(runner, { signal: controller.signal })) {
        updates.push(update);
        if (update.type === "update") setTimeout(() => controller.abort(reason));
      }
    },
    (error) => error === reason,
  );

  assert.deepEqual(summary(updates), [
    [1, "start", "toolu_weather", undefined],
    [1, "update", "toolu_weather", { city: "Pa" }],
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, true);
  assert.deepEqual(runs, []);
});

test("tool runner: an error event mid-turn rejects the read and runs no tool", async () => {
  const overloaded = {
    type: "error",
    error: { type: "overloaded_error", message: "Overloaded" },
  };
  const { client, requests } = serve([...toolTurn.slice(0, 3), overloaded]);
  const { runner, runs } = weatherRunner(client);
  const updates = [];
  await assert.rejects(
    async () => {
      for await (const update of readToolInputs(runner)) updates.push(update);
    },
    (error) => {
      assert.match(error.message, /Overloaded/);
      return true;
    },
  );

  assert.deepEqual(
    updates.filter((u) => u.type === "complete"),
    [],
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(runs, []);
});
