import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import { createAiResponse } from "../src/ai.js";
import { pngImage, animatedGif } from "./fixtures/images.js";
import { responsesModel, responsesStream, installFetchMock, sseEvent } from "./fixtures/providers.js";

const models = [responsesModel];
const question = [{ role: "user", content: "hello" }];

test("SSE terminal events settle without EOF and cancel the open connection", { timeout: 2000 }, async (t) => {
  for (const [terminal, expectedError] of [
    [{ type: "response.completed", response: { output_text: "answer" } }],
    ["[DONE]", "remote stream ended before response.completed"],
    ...["response.failed", "response.incomplete", "error"].map((type) => [
      { type, error: { message: "SENTINEL-secret" } }, `remote stream failed (${type})`
    ])
  ]) {
    await t.test(terminal.type || terminal, async (t) => {
      let cancelled = false;
      const stream = new ReadableStream({
        start(controller) {
          const data = terminal === "[DONE]" ? "data: [DONE]\n\n" : sseEvent(terminal);
          controller.enqueue(new TextEncoder().encode(data + sseEvent({
            type: "response.output_text.delta", delta: "must not read after terminal"
          })));
        },
        cancel() {
          cancelled = true;
          // Cleanup itself must not hold the completed request open.
          return new Promise(() => {});
        }
      });
      t.mock.method(globalThis, "fetch", async () => new Response(stream));
      const request = createAiResponse(question, { models });
      if (expectedError) {
        await assert.rejects(request, { message: expectedError });
      } else {
        assert.equal(await request, "answer");
      }
      assert.equal(cancelled, true);
      assert.equal(stream.locked, false);
    });
  }
});

test("Heartbeats and partial frames cannot keep a stalled stream alive", { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let source;
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { source = controller; },
    cancel() { cancelled = true; }
  });
  t.mock.method(globalThis, "fetch", async () => new Response(stream));
  const result = assert.rejects(createAiResponse(question, { models }), { message: "AI stream timed out waiting for an event" });
  await setImmediate();
  t.mock.timers.tick(299_999);
  source.enqueue(new TextEncoder().encode(': keepalive\n\ndata: {"type":"ping"}\n\ndata: invalid\n\ndata: {"type":'));
  await setImmediate();
  assert.equal(cancelled, false);
  t.mock.timers.tick(1);
  await result;
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test("SSE idle deadline resets on reasoning progress and excludes callback time", { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let source;
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { source = controller; },
    cancel() { cancelled = true; }
  });
  t.mock.method(globalThis, "fetch", async () => new Response(stream));
  const result = createAiResponse(question, { models, onDelta: () => {
    t.mock.timers.tick(300_001);
    assert.equal(cancelled, false, "connector callbacks are outside the network idle deadline");
  } });
  await setImmediate();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(299_999);
    source.enqueue(new TextEncoder().encode(sseEvent({ type: "response.reasoning_summary_text.delta", delta: "thinking" })));
    await setImmediate();
    assert.equal(cancelled, false);
  }
  source.enqueue(new TextEncoder().encode(
    sseEvent({ type: "response.output_text.delta", delta: "answer" }) +
    sseEvent({ type: "response.completed" })
  ));
  assert.equal(await result, "answer");
  assert.equal(cancelled, true);
});

test("Responses fails on an EOF error without exposing provider details", async (t) => {
  const response = new Response('data: {"type":"error","error":{"message":"SENTINEL-secret"}}');
  t.mock.method(globalThis, "fetch", async () => response);
  await assert.rejects(createAiResponse(question, { models }), { message: "remote stream failed (error)" });
  assert.equal(response.body.locked, false);
});

test("Aborts when response headers never arrive", { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fetch = t.mock.method(globalThis, "fetch", (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const result = assert.rejects(createAiResponse(question, { models }), {
    message: "AI request timed out waiting for response headers"
  });
  t.mock.timers.tick(300_000);
  await result;
  assert.equal(fetch.mock.callCount(), 1);
});

const protocolPreamble = "[APP_CONTEXT_PROTOCOL_START]";
const userTurnDelimiter = "[APP_ORIGINAL_USER_TURN_FOLLOWS]";
process.env.TZ = "Asia/Seoul";
const timestamp = Date.UTC(2026, 11, 12, 5, 3, 5);
const sentAt = "[APP_USER_TURN_SENT_AT] Sat Dec 12 2026 14:03:05 GMT+0900 (Korean Standard Time)";

test("adds a static protocol preamble and assistant delimiter before every original user turn", async (t) => {
  const context = [
    { role: "user", content: "past text", timestamp },
    {
      role: "user",
      content: [{ type: "input_image", image_url: "data:image/png;base64,YQ==" }],
      timestamp
    },
    { role: "assistant", content: "answer" },
    { role: "user", content: "current text", timestamp }
  ];
  Object.freeze(context[1].content[0]);
  Object.freeze(context[1].content);
  for (const message of context) Object.freeze(message);
  Object.freeze(context);

  let marked;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    marked = JSON.parse(init.body).input;
    return responsesStream([{ type: "response.output_text.delta", delta: "ok" }]);
  });
  await createAiResponse(context, { models });

  assert.deepEqual(marked, [
    { role: "user", content: protocolPreamble },
    { role: "assistant", content: userTurnDelimiter },
    { role: "user", content: sentAt },
    { role: "user", content: "past text" },
    { role: "assistant", content: userTurnDelimiter },
    { role: "user", content: sentAt },
    {
      role: "user",
      content: [{ type: "input_image", image_url: "data:image/png;base64,YQ==" }]
    },
    { role: "assistant", content: "answer" },
    { role: "assistant", content: userTurnDelimiter },
    { role: "user", content: sentAt },
    { role: "user", content: "current text" }
  ]);
});

test("Responses forwards explicit reasoning effort and omits reasoning when unset", async (t) => {
  let body;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    body = JSON.parse(init.body);
    return responsesStream([{ type: "response.output_text.delta", delta: "answer" }]);
  });
  for (const effort of [undefined, "none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(await createAiResponse(question, { models, reasoningEffort: effort }), "answer");
    assert.deepEqual(body.reasoning, effort ? { effort } : undefined);
  }
});

test("Responses retries empty replies up to the configured limit", async (t) => {
  t.mock.method(console, "warn", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => responsesStream([]));
  assert.equal(await createAiResponse(question, { models, emptyRetryCount: 2 }), "");
  assert.equal(fetch.mock.callCount(), 3);
});

test("Authentication failures expose only the provider, model and status", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response("private", { status: 401, headers: { "x-error": "private" } })
  );
  await assert.rejects(createAiResponse(question, { models }), {
    message: "remote request failed (model=gpt-test, HTTP 401)"
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("compatible providers fall back on HTTP 429 only before output starts", async (t) => {
  const router = { api: "responses", baseUrl: "https://example.org/v1", apiKey: "test-key" };
  const local = { api: "chat-completions", baseUrl: "http://localhost:8000/v1" };
  const models = [
    { provider: "router", name: "first", providerConfig: router },
    { provider: "local", name: "second", providerConfig: local },
    { provider: "router", name: "last", providerConfig: router }
  ];
  const file = { filename: "result.txt", content: "answer" };
  const fetchMock = installFetchMock(() => {
    if (fetchMock.calls.length !== 2) return new Response(null, { status: 429 });
    return new Response(sseEvent({ choices: [{
      delta: { tool_calls: [{
        index: 0, id: "call", type: "function",
        function: { name: "attach_file", arguments: JSON.stringify(file) }
      }] },
      finish_reason: "tool_calls"
    }] }));
  });
  t.after(fetchMock.restore);
  const files = [];
  await assert.rejects(createAiResponse([{ role: "user", content: "go" }], {
    models, onFile: (item) => files.push(item)
  }), /\[local\] rate limited on model=second/);
  assert.deepEqual(files, [file]);
  assert.deepEqual(fetchMock.calls.map(({ init }) => JSON.parse(init.body).model), ["first", "second", "second"]);
});

test("Chat Completions rejects interrupted streams and OpenRouter stream errors", async () => {
  const providerConfig = { api: "chat-completions", baseUrl: "https://example.org/api/v1" };
  const models = [{ provider: "router", name: "test", providerConfig }];
  for (const [tail, message] of [
    ["data: [DONE]\n\n", "router stream ended before finish_reason"],
    [sseEvent({ error: { code: 502, message: "private" }, choices: [{ finish_reason: "error" }] }),
      "router stream failed (error)"]
  ]) {
    const fetchMock = installFetchMock(() => new Response(
      sseEvent({ choices: [{ delta: { content: "partial" } }] }) + tail
    ));
    try {
      await assert.rejects(createAiResponse([{ role: "user", content: "go" }], { models }), { message });
    } finally {
      fetchMock.restore();
    }
  }
});

function imageCall(id, args) {
  return {
    type: "function_call", id: `item-${id}`, call_id: id,
    name: "generate_image", arguments: typeof args === "string" ? args : JSON.stringify(args)
  };
}

for (const [format, buffer, gif, prefix, interrupted = false, imageGenerationModel] of [
  ["png", pngImage, undefined, "Here you go."],
  ["gif", animatedGif, { frame_count: 2, frame_duration_ms: 200 }, "", false, "custom-image-model"],
  ["png", pngImage, undefined, "", true]
]) {
  test(`Responses ${format} generation preserves bytes, progress, reasoning, and image-only success${interrupted ? " after interrupted arguments" : ""}`, async (t) => {
    const reasoning = { type: "reasoning", id: "reasoning-image", encrypted_content: "encrypted", summary: [] };
    const call = imageCall("image-call", { prompt: "A bouncing ball", ...(gif ? { gif } : {}) });
    let responseCalls = 0;
    let imageCalls = 0;
    const images = [];
    const events = [];
    const mock = installFetchMock(async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(init.headers.Authorization, "Bearer test-key");
      if (url.endsWith("/images/generations")) {
        imageCalls++;
        assert.equal(events.length, 1);
        assert.equal(events[0].type, "image_generation.started");
        assert.deepEqual(body, {
          model: imageGenerationModel ?? "gpt-image-2.6-sunburst", prompt: "A bouncing ball", quality: "auto", size: "auto", background: "opaque",
          ...(gif ? { output_format: "gif", ...gif } : {})
        });
        assert.equal(init.headers.Accept, "application/json");
        return Response.json({ data: [{ b64_json: buffer.toString("base64") }] });
      }
      assert.ok(url.endsWith("/v1/responses"));
      responseCalls++;
      assert.equal(body.model, "gpt-test");
      assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
      if (interrupted && responseCalls === 1) {
        let chunks = 0;
        return {
          ok: true, status: 200,
          body: new ReadableStream({
            pull(controller) {
              if (chunks++ === 0) controller.enqueue(new TextEncoder().encode(sseEvent({ type: "response.output_item.added", item: call })));
              else controller.error(new TypeError("terminated"));
            }
          })
        };
      }
      if (responseCalls === (interrupted ? 2 : 1)) {
        assert.equal(imageCalls, 0);
        assert.equal(events.length, 0);
        return responsesStream([
          { type: "response.output_text.delta", delta: prefix },
          { type: "response.output_item.done", item: reasoning },
          { type: "response.output_item.added", item: call },
          { type: "response.output_item.done", item: call }
        ]);
      }
      assert.equal(responseCalls, interrupted ? 3 : 2);
      assert.deepEqual(body.input.find((item) => item.type === "reasoning"), reasoning);
      assert.deepEqual(body.input.find((item) => item.type === "function_call"), call);
      const output = body.input.find((item) => item.type === "function_call_output");
      assert.equal(output.call_id, call.call_id);
      assert.deepEqual(output.output[0], { type: "input_image", image_url: `data:image/${format};base64,${buffer.toString("base64")}` });
      assert.equal(output.output[1].type, "input_text");
      return responsesStream([]);
    });
    t.after(() => mock.restore());
    const result = await createAiResponse([{ role: "user", content: "Draw a ball" }], {
      models, imageGeneration: true, emptyRetryCount: 2,
      imageGenerationModel,
      onImage: (buffer, meta) => images.push({ buffer, ...meta }),
      onImageEvent: (event) => {
        events.push(event);
        if (interrupted) throw new Error("progress unavailable");
      }
    });
    assert.equal(result, prefix);
    assert.equal(responseCalls, interrupted ? 3 : 2);
    assert.equal(imageCalls, 1);
    assert.deepEqual(images, [{ buffer, id: "image-call", revisedPrompt: "A bouncing ball", format }]);
    assert.equal(events.length, 1);
    assert.equal(events[0].callId, "image-call");
    assert.equal(events[0].firstEventInAttempt, true);
  });
}

test("Responses edits recent attachments and then the generated still image", async (t) => {
  const urls = ["old", "one", "two"].map((value) => `data:image/png;base64,${Buffer.from(value).toString("base64")}`);
  let responses = 0;
  const edits = [];
  const mock = installFetchMock(async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/images/edits")) {
      edits.push(body);
      return Response.json({ data: [{ b64_json: (edits.length === 1 ? pngImage : animatedGif).toString("base64") }] });
    }
    assert.ok(url.endsWith("/v1/responses"));
    responses++;
    if (responses < 3) {
      return responsesStream([{ type: "response.output_item.done", item: imageCall(`edit-${responses}`, {
        prompt: "Combine the references", num_last_images_to_include: responses === 1 ? 2 : 1,
        ...(responses === 2 ? { gif: {}, transparent_background: true } : {})
      }) }]);
    }
    return responsesStream([{ type: "response.output_text.delta", delta: "Edited twice." }]);
  });
  t.after(() => mock.restore());
  const seen = [];
  const result = await createAiResponse([
    { role: "user", content: [{ type: "input_image", image_url: urls[0] }] },
    { role: "assistant", content: "Old image" },
    { role: "user", content: [{ type: "input_text", text: "Combine these" }, ...urls.slice(1).map((image_url) => ({ type: "input_image", image_url }))] }
  ], { models, imageGeneration: true, imageGenerationModel: "custom-edit-model", onImage: (buffer, meta) => seen.push(meta.format) });
  assert.equal(result, "Edited twice.");
  assert.deepEqual(edits.map((edit) => edit.model), ["custom-edit-model", "custom-edit-model"]);
  assert.deepEqual(edits[0].images, urls.slice(1).map((image_url) => ({ image_url })));
  assert.equal(edits[0].output_format, undefined);
  assert.deepEqual(edits[1].images, [{ image_url: `data:image/png;base64,${pngImage.toString("base64")}` }]);
  assert.equal(edits[1].output_format, "gif");
  assert.equal(edits[1].background, "transparent");
  assert.equal(edits[1].frame_count, undefined);
  assert.deepEqual(seen, ["png", "gif"]);
});

test("Responses image errors return tool results without restarting image generation", async (t) => {
  const cases = [
    { args: "{", error: /invalid JSON/ },
    { args: {}, error: /prompt/ },
    { args: { prompt: "draw", gif: { frame_count: 1 } }, error: /frame_count/ },
    { args: { prompt: "draw", gif: { frame_duration_ms: 2001 } }, error: /frame_duration_ms/ },
    { args: { prompt: "draw", transparent_background: "true" }, error: /transparent_background/ },
    { args: { prompt: "draw", num_last_images_to_include: 6 }, error: /num_last_images_to_include/ },
    { args: { prompt: "draw", num_last_images_to_include: 1 }, error: /available/ },
    { args: { prompt: "draw", num_last_images_to_include: 1 }, context: [{ type: "input_image", image_url: `data:image/gif;base64,${animatedGif.toString("base64")}` }], error: /still image/ },
    { args: { prompt: "draw" }, response: {}, error: /image data/ },
    { args: { prompt: "draw" }, response: { data: [{ b64_json: "!!!!" }] }, error: /image data/ },
    { args: { prompt: "draw", gif: {} }, status: 400, response: { detail: "SENTINEL-image-error-secret" }, error: /HTTP 400/ },
    { args: { prompt: "draw" }, status: 429, error: /HTTP 429/, emptyFinal: true },
    { args: { prompt: "draw" }, status: 429, error: /HTTP 429/, followupFailure: true },
    { args: { prompt: "draw" }, throwOnImage: true, error: /deliver/ }
  ];
  for (const scenario of cases) {
    await t.test(scenario.error.toString(), async (t) => {
      let responses = 0;
      let imageRequests = 0;
      const mock = installFetchMock(async (url, init) => {
        if (url.endsWith("/images/generations")) {
          imageRequests++;
          return Response.json(scenario.response ?? { data: [{ b64_json: pngImage.toString("base64") }] }, { status: scenario.status || 200 });
        }
        assert.ok(url.endsWith("/v1/responses"));
        responses++;
        if (responses === 1) return responsesStream([{ type: "response.output_item.done", item: imageCall("bad-image", scenario.args) }]);
        assert.equal(responses, 2);
        const output = JSON.parse(init.body).input.find((item) => item.type === "function_call_output").output;
        assert.match(output, scenario.error);
        assert.doesNotMatch(output, /SENTINEL-image-error-secret/);
        if (scenario.followupFailure) throw new TypeError("fetch failed");
        return responsesStream([{ type: "response.output_text.delta", delta: scenario.emptyFinal ? "" : "Could not generate the image." }]);
      });
      t.after(() => mock.restore());
      const result = createAiResponse([{ role: "user", content: scenario.context ?? "Draw" }], {
        models, imageGeneration: true,
        onImage: () => { if (scenario.throwOnImage) throw new Error("delivery failed"); else assert.fail("Unexpected delivery"); }
      });
      if (scenario.followupFailure) await assert.rejects(result, /fetch failed/);
      else assert.equal(await result, scenario.emptyFinal ? "" : "Could not generate the image.");
      assert.equal(imageRequests, scenario.response || scenario.status || scenario.throwOnImage ? 1 : 0);
    });
  }
});
