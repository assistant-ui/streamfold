import assert from "node:assert/strict";
import test from "node:test";
import { GoogleGenAI } from "@google/genai";
import { readStructured } from "../packages/core/src/index.js";
import { gemini } from "../packages/core/src/gemini.js";

test("reads function arguments from the Google SDK Interactions SSE stream", async () => {
  const events = [
    { event_type: "step.start", index: 0, step: { type: "thought" } },
    { event_type: "step.stop", index: 0 },
    { event_type: "step.start", index: 1, step: { type: "function_call", id: "weather", name: "get_weather", arguments: {} } },
    { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '{"location":"San ' } },
    { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: 'Francisco, CA"}' } },
    { event_type: "step.stop", index: 1 },
    { event_type: "interaction.completed", interaction: { id: "interaction-1", status: "requires_action", object: "interaction", model: "gemini-3.8-flash" } },
  ];
  const client = new GoogleGenAI({
    apiKey: "test-key",
    httpOptions: {
      fetch: async () => new Response(
        events.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    },
  });
  const source = await client.interactions.create({
    model: "gemini-3.8-flash", input: "Weather in San Francisco?", stream: true,
  });
  const updates = [];
  for await (const update of readStructured(source, { integration: gemini, limits: { snapshots: "immutable" } })) {
    updates.push(update);
  }
  assert.deepEqual(updates.map(({ type }) => type), ["start", "update", "update", "complete"]);
  assert.deepEqual(updates[1].partialValue, { location: "San " });
  assert.deepEqual(updates.at(-1).value, { location: "San Francisco, CA" });
  assert.equal(updates.at(-1).id, "weather");
});

test("Google SDK terminal failures never emit successful pending argument completions", async () => {
  for (const status of ["failed", "cancelled", "incomplete", "budget_exceeded"]) {
    const events = [
      { event_type: "step.start", index: 0, step: { type: "function_call", id: "weather", name: "weather", arguments: {} } },
      { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"city":"Paris"}' } },
      { event_type: "interaction.completed", interaction: { id: "interaction", status, object: "interaction" } },
    ];
    const client = new GoogleGenAI({
      apiKey: "test-key",
      httpOptions: {
        fetch: async () => new Response(
          events.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      },
    });
    const source = await client.interactions.create({
      model: "gemini-3.8-flash", input: "Weather in Paris?", stream: true,
    });
    const completed = [];
    await assert.rejects(async () => {
      for await (const update of readStructured(source, { integration: gemini })) {
        if (update.type === "complete") completed.push(update);
      }
    }, { message: `Gemini interaction ${status}`, code: "INTEGRATION_ERROR" });
    assert.deepEqual(completed, []);
  }
});

for (const pending of [false, true]) {
  test(`Google SDK failed status updates reject ${pending ? "pending arguments" : "an empty stream"}`, async () => {
    for (const status of ["failed", "cancelled", "incomplete", "budget_exceeded"]) {
      const details = { event_type: "interaction.status_update", interaction_id: "interaction", status };
      const events = [
        ...(pending ? [
          { event_type: "step.start", index: 0, step: { type: "function_call", id: "weather", name: "weather", arguments: {} } },
          { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"city":"Paris"}' } },
        ] : []),
        details,
      ];
      const client = new GoogleGenAI({
        apiKey: "test-key",
        httpOptions: {
          fetch: async () => new Response(
            events.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
            { headers: { "Content-Type": "text/event-stream" } },
          ),
        },
      });
      const source = await client.interactions.create({
        model: "gemini-3.8-flash", input: "Weather in Paris?", stream: true,
      });
      let closed = false;
      let readPastFailure = false;
      const decoded = (async function* () {
        try {
          for await (const event of source) {
            yield event;
            if (event.event_type === "interaction.status_update") readPastFailure = true;
          }
        } finally {
          closed = true;
        }
      })();
      const completed = [];
      await assert.rejects(async () => {
        for await (const update of readStructured(decoded, { integration: gemini })) {
          if (update.type === "complete") completed.push(update);
        }
      }, (error) => {
        assert.equal(error.message, `Gemini interaction ${status}`);
        assert.equal(error.code, "INTEGRATION_ERROR");
        assert.equal(error.eventType, "interaction.status_update");
        assert.deepEqual(error.cause, details);
        return true;
      });
      assert.deepEqual(completed, []);
      assert.equal(closed, true);
      assert.equal(readPastFailure, false);
    }
  });

  test(`Google SDK error events reject ${pending ? "pending arguments" : "an empty stream"}`, async () => {
    const details = { code: "gateway_timeout", message: "Deadline expired before operation could complete." };
    const events = [
      ...(pending ? [
        { event_type: "step.start", index: 0, step: { type: "function_call", id: "weather", name: "weather", arguments: {} } },
        { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"city":"Paris"}' } },
      ] : []),
      { event_type: "error", error: details },
    ];
    const client = new GoogleGenAI({
      apiKey: "test-key",
      httpOptions: {
        fetch: async () => new Response(
          events.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      },
    });
    const source = await client.interactions.create({
      model: "gemini-3.8-flash", input: "Weather in Paris?", stream: true,
    });
    let closed = false;
    let readPastFailure = false;
    const decoded = (async function* () {
      try {
        for await (const event of source) {
          yield event;
          if (event.event_type === "error") readPastFailure = true;
        }
      } finally {
        closed = true;
      }
    })();
    const completed = [];
    await assert.rejects(async () => {
      for await (const update of readStructured(decoded, { integration: gemini })) {
        if (update.type === "complete") completed.push(update);
      }
    }, (error) => {
      assert.equal(error.message, details.message);
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.eventType, "error");
      assert.deepEqual(error.cause, details);
      return true;
    });
    assert.deepEqual(completed, []);
    assert.equal(closed, true);
    assert.equal(readPastFailure, false);
  });
}

test("Google SDK streams reject empty function calls that end before step.stop", async () => {
  const startStep = { event_type: "step.start", index: 0, step: { type: "function_call", id: "weather", name: "weather", arguments: {} } };
  const stopStep = { event_type: "step.stop", index: 0 };
  const completedInteraction = { event_type: "interaction.completed", interaction: { id: "interaction", status: "requires_action", object: "interaction" } };
  for (const [events, expected] of [
    [[startStep], undefined],
    [[startStep, { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: "" } }], undefined],
    [[startStep, stopStep], {}],
    [[startStep, stopStep, completedInteraction], {}],
  ]) {
    const client = new GoogleGenAI({
      apiKey: "test-key",
      httpOptions: {
        fetch: async () => new Response(
          events.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      },
    });
    const source = await client.interactions.create({
      model: "gemini-3.8-flash", input: "Weather?", stream: true,
    });
    const completed = [];
    const read = async () => {
      for await (const update of readStructured(source, { integration: gemini })) {
        if (update.type === "complete") completed.push({ id: update.id, value: update.value });
      }
    };
    if (expected === undefined) {
      await assert.rejects(read, { code: "INTEGRATION_ERROR", id: "weather", adapter: "gemini" });
      assert.deepEqual(completed, []);
    } else {
      await read();
      assert.deepEqual(completed, [{ id: "weather", value: expected }]);
    }
  }
});

const hopClient = (hops, requests) => new GoogleGenAI({
  apiKey: "test-key",
  httpOptions: {
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requests.push(await request.json());
      const events = hops[requests.length - 1];
      if (events === undefined) throw new Error(`unexpected hop ${requests.length}`);
      return new Response(
        events.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  },
});
const firstHop = [
  { event_type: "interaction.created", interaction: { id: "hop-1", status: "in_progress" } },
  { event_type: "step.start", index: 0, step: { type: "function_call", id: "write", name: "write_file", arguments: {} } },
  { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"path":"a.txt","body":"first half ' } },
  { event_type: "interaction.completed", interaction: { id: "hop-1", status: "requires_continuation", continuation_token: "token-1" } },
];

test("Google SDK automatic continuation keeps a function call open across hops", async () => {
  const requests = [];
  const client = hopClient([firstHop, [
    { event_type: "interaction.created", interaction: { id: "hop-2", status: "in_progress" } },
    { event_type: "step.start", index: 0, step: { type: "function_call", id: "write", name: "write_file", arguments: {} } },
    { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: 'second half"}' } },
    { event_type: "step.stop", index: 0 },
    { event_type: "step.start", index: 1, step: { type: "function_call", id: "read", name: "read_file", arguments: {} } },
    { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '{"path":"b.txt"}' } },
    { event_type: "step.stop", index: 1 },
    { event_type: "interaction.completed", interaction: { id: "hop-2", status: "requires_action" } },
  ]], requests);
  const source = await client.interactions.create({
    model: "gemini-3.8-flash", input: "Write a.txt, then read b.txt", stream: true,
  });
  const updates = [];
  for await (const update of readStructured(source, { integration: gemini, limits: { snapshots: "immutable" } })) {
    updates.push(update);
  }
  // The SDK's own continuation ran: one request per hop, the second resuming hop-1.
  assert.equal(requests.length, 2);
  assert.equal(requests[0].input, "Write a.txt, then read b.txt");
  assert.equal(requests[1].input, undefined);
  assert.equal(requests[1].continuation_token, "token-1");
  assert.equal(requests[1].previous_interaction_id, "hop-1");
  assert.deepEqual(updates.map(({ type, id }) => `${type}:${id}`), [
    "start:write", "update:write", "update:write", "start:read", "update:read", "complete:write", "complete:read",
  ]);
  assert.deepEqual(updates[1].partialValue, { path: "a.txt", body: "first half " });
  assert.deepEqual(updates.filter(({ type }) => type === "complete").map(({ id, value }) => ({ id, value })), [
    { id: "write", value: { path: "a.txt", body: "first half second half" } },
    { id: "read", value: { path: "b.txt" } },
  ]);
});

test("Google SDK streams left at requires_continuation fail with the continuation token", async () => {
  const requests = [];
  const client = hopClient([firstHop], requests);
  const warn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    const source = await client.interactions.create({
      model: "gemini-3.8-flash", input: "Write a.txt", stream: true, automatic_continuation: false,
    });
    const completed = [];
    await assert.rejects(async () => {
      for await (const update of readStructured(source, { integration: gemini })) {
        if (update.type === "complete") completed.push(update);
      }
    }, (error) => {
      assert.equal(error.code, "INTEGRATION_ERROR");
      assert.equal(error.adapter, "gemini");
      assert.match(error.message, /ended after a hop with status requires_continuation/);
      assert.equal(error.cause.continuation_token, "token-1");
      return true;
    });
    assert.deepEqual(completed, []);
  } finally {
    console.warn = warn;
  }
  assert.equal(requests.length, 1);
  // The SDK warns once per process when a stream stops without continuing.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /status='requires_continuation'/);
});
