import assert from "node:assert/strict";
import test from "node:test";
import Anthropic, { BetaFallbackState, betaRefusalFallbackMiddleware } from "@anthropic-ai/sdk";
import { readStructured } from "../packages/core/src/index.js";
import { anthropic } from "../packages/core/src/anthropic.js";

for (const api of ["standard", "beta"]) {
  test(`Anthropic ${api} SDK retains initial inputs without masking truncated arguments`, async () => {
    for (const [deltas, expected, initial = {}, type = "tool_use"] of [
      [[], {}],
      ...(api === "beta" ? [
        [[], { city: "Paris" }, { city: "Paris" }, "mcp_tool_use"],
        [[""], {}, {}, "mcp_tool_use"],
        [['{"city":"Ro', 'me"}'], { city: "Rome" }, {}, "mcp_tool_use"],
        [['{"city":'], undefined, {}, "mcp_tool_use"],
      ] : []),
      [[], { city: "Paris" }, { city: "Paris" }],
      [[], { query: "weather" }, { query: "weather" }, "server_tool_use"],
      [['{"city":'], undefined, { city: "Paris" }],
      [['{"city":"Rome"}'], { city: "Rome" }, { city: "Paris" }],
      [[""], {}],
      [["{}"], {}],
      [["", '{"city":', '"Paris"}'], { city: "Paris" }],
      [['{"city":'], undefined],
    ]) {
      const events = [
        { type: "message_start", message: { id: "message", type: "message", role: "assistant", content: [], model: "test-model", stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type, id: "weather", name: "weather", input: initial, ...(type === "mcp_tool_use" ? { server_name: "weather-tools" } : {}) } },
        ...deltas.map((partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ];
      const client = new Anthropic({
        apiKey: "test-key",
        fetch: async () => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "Content-Type": "text/event-stream" },
        }),
      });
      const messages = api === "standard" ? client.messages : client.beta.messages;
      const request = { model: "test-model", max_tokens: 32, messages: [{ role: "user", content: "Weather?" }] };
      if (expected !== undefined) {
        const native = await messages.stream(request).finalMessage();
        assert.deepEqual(native.content[0].input, expected);
      }
      const source = await messages.create({ ...request, stream: true });
      const completed = [];
      const read = async () => {
        for await (const update of readStructured(source, { integration: anthropic })) {
          if (update.type === "complete") completed.push({ id: update.id, value: update.value });
        }
      };
      if (expected === undefined) {
        await assert.rejects(read, { code: "INCOMPLETE_JSON", adapter: "anthropic" });
        assert.deepEqual(completed, []);
      } else {
        await read();
        assert.deepEqual(completed, [{ id: "weather", value: expected }]);
      }
    }
  });
}

for (const api of ["standard", "beta"]) {
  test(`Anthropic ${api} SDK rejects a stream that ends after a tool block starts`, async () => {
    for (const [deltas, initial] of [[[], {}], [[""], {}], [[], { city: "Paris" }]]) {
      const events = [
        { type: "message_start", message: { id: "message", type: "message", role: "assistant", content: [], model: "test-model", stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "weather", input: initial } },
        ...deltas.map((partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
      ];
      const client = new Anthropic({
        apiKey: "test-key",
        fetch: async () => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "Content-Type": "text/event-stream" },
        }),
      });
      const messages = api === "standard" ? client.messages : client.beta.messages;
      const source = await messages.create({ model: "test-model", max_tokens: 32, messages: [{ role: "user", content: "Weather?" }], stream: true });
      const completed = [];
      await assert.rejects(async () => {
        for await (const update of readStructured(source, { integration: anthropic })) {
          if (update.type === "complete") completed.push(update);
        }
      }, { code: "INTEGRATION_ERROR", id: "toolu_1", adapter: "anthropic" });
      assert.deepEqual(completed, []);
    }
  });
}

// betaRefusalFallbackMiddleware retries a refused stream on the next model and
// splices its events on: it closes the refused model's open blocks, adds a
// `fallback` block, and shifts the fallback model's block indices.
test("Anthropic SDK refusal fallback middleware drops calls cut off before the fallback", async () => {
  const messageStart = (model) => ({ type: "message_start", message: { id: `msg_${model}`, type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  const toolStart = (index, id) => ({ type: "content_block_start", index, content_block: { type: "tool_use", id, name: "shell", input: {} } });
  const json = (index, partial_json) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
  const stop = (index) => ({ type: "content_block_stop", index });
  const end = (stop_reason, token) => [
    { type: "message_delta", delta: { stop_reason, stop_sequence: null, stop_details: stop_reason === "refusal" ? { type: "refusal", category: "cyber", explanation: null, fallback_credit_token: token, fallback_has_prefill_claim: false } : null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  const fallbackTurn = (model) => [messageStart(model), toolStart(0, "toolu_F"), json(0, '{"cmd":"pwd"}'), stop(0), ...end("tool_use")];

  async function read(fallbacks, ...turns) {
    const models = [];
    const errors = [];
    const client = new Anthropic({
      apiKey: "test-key",
      maxRetries: 0,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      middleware: [betaRefusalFallbackMiddleware(fallbacks.map((model) => ({ model })), { onError: (error) => errors.push(error.kind) })],
      fetch: async (_url, init) => {
        models.push(JSON.parse(init.body).model);
        const events = turns.shift();
        assert.ok(events, "The middleware sent more requests than the test expects.");
        return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    const source = await client.beta.messages.create(
      { model: "primary", max_tokens: 64, stream: true, messages: [{ role: "user", content: "List files." }] },
      { fallbackState: new BetaFallbackState() },
    );
    const types = [];
    const completed = [];
    const diagnostics = [];
    let pool;
    let error;
    async function* events() {
      for await (const event of source) {
        types.push(event.type === "content_block_start" ? event.content_block.type : event.type);
        yield event;
      }
    }
    try {
      for await (const update of readStructured(events(), {
        integration(ownedPool, options) {
          pool = ownedPool;
          return anthropic(ownedPool, options);
        },
        onDiagnostic: ({ code }) => diagnostics.push(code),
      })) if (update.type === "complete") completed.push([update.id, update.value]);
    } catch (caught) {
      error = caught;
    }
    assert.equal(pool.size, 0);
    return { models, errors, types, completed, diagnostics, error };
  }

  // A refusal right after a tool block starts: the middleware closes it with no input.
  const empty = await read(["fallback-model"],
    [messageStart("primary"), toolStart(0, "toolu_A"), ...end("refusal", "credit")],
    fallbackTurn("fallback-model"));
  assert.deepEqual(empty.models, ["primary", "fallback-model"]);
  assert.ok(empty.types.includes("fallback"));
  assert.equal(empty.error, undefined);
  assert.deepEqual(empty.completed, [["toolu_F", { cmd: "pwd" }]]);
  assert.deepEqual(empty.diagnostics, []);

  // A refusal during the second call: the middleware closes it mid-JSON.
  const cut = await read(["fallback-model"],
    [messageStart("primary"), toolStart(0, "toolu_A"), json(0, '{"cmd":"ls"}'), stop(0), toolStart(1, "toolu_B"), json(1, '{"cmd":"rm'), ...end("refusal", "credit")],
    fallbackTurn("fallback-model"));
  assert.equal(cut.error, undefined);
  // toolu_A completed when toolu_B started, before the refusal; the SDK's eager
  // tool runner starts it at the same point.
  assert.deepEqual(cut.completed, [["toolu_A", { cmd: "ls" }], ["toolu_F", { cmd: "pwd" }]]);

  // A chain: the first fallback refuses mid-call too, and the second serves.
  const chain = await read(["fallback-model", "last-model"],
    [messageStart("primary"), toolStart(0, "toolu_A"), json(0, '{"cmd":"l'), ...end("refusal", "credit")],
    [messageStart("fallback-model"), toolStart(0, "toolu_B"), json(0, '{"cmd":'), ...end("refusal", "credit-2")],
    fallbackTurn("last-model"));
  assert.deepEqual(chain.models, ["primary", "fallback-model", "last-model"]);
  assert.equal(chain.types.filter((type) => type === "fallback").length, 2);
  assert.equal(chain.error, undefined);
  assert.deepEqual(chain.completed, [["toolu_F", { cmd: "pwd" }]]);

  // A refusal without a credit token reaches the reader, which fails closed.
  const plain = await read(["fallback-model"],
    [messageStart("primary"), toolStart(0, "toolu_A"), json(0, '{"cmd":"ls"}'), stop(0), ...end("refusal", null)]);
  assert.deepEqual(plain.models, ["primary"]);
  assert.deepEqual(plain.errors, ["no_credit_token"]);
  assert.equal(plain.error.code, "INTEGRATION_ERROR");
  assert.equal(plain.error.eventType, "message_delta");
  assert.deepEqual(plain.completed, []);
  assert.deepEqual(plain.diagnostics, ["STREAM_ERROR"]);

  // The fallback refuses too and the chain is exhausted.
  const exhausted = await read(["fallback-model"],
    [messageStart("primary"), toolStart(0, "toolu_A"), json(0, '{"cmd":"l'), ...end("refusal", "credit")],
    [messageStart("fallback-model"), toolStart(0, "toolu_B"), json(0, '{"cmd":"ls"}'), stop(0), ...end("refusal", "credit-2")]);
  assert.deepEqual(exhausted.errors, ["chain_exhausted"]);
  assert.equal(exhausted.error.code, "INTEGRATION_ERROR");
  assert.deepEqual(exhausted.completed, []);
});
