// Integration tests for provider requests, streaming, and image generation.
// Uses Node's built-in test runner (node --test). No external deps.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import { createAiResponse, __testing__ } from "../src/ai.js";
import { pngImage, animatedGif } from "./fixtures/images.js";
import { __testing__ as codexAuthTesting } from "../src/codex-auth.js";

const {
  parseResponsesSseStream,
  parseAnthropicSseStream,
  callCodex,
  callAnthropic,
  addOriginalUserTurnProtocol,
  toResponsesInput,
  toAnthropicMessages,
  parseAnthropicImageDataUrl
} = __testing__;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a ReadableStream that emits the given string as a single UTF-8 chunk. */
function streamFromString(str) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(str));
      controller.close();
    }
  });
}

/**
 * Build a fake Response-like object compatible with what callCodex awaits.
 * We only need ok/status/body/text.
 */
function fakeOkResponseWithStream(sseString, terminalType = "response.completed") {
  sseString += sseEvent({ type: terminalType });
  return {
    ok: true,
    status: 200,
    body: streamFromString(sseString),
    text: async () => sseString
  };
}

/**
 * Install a global.fetch mock that captures request bodies per URL prefix.
 * Returns { restore, calls } where calls is an array of { url, init }.
 */
function installFetchMock(handler) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return {
    calls,
    restore() {
      global.fetch = original;
    }
  };
}

/** Install a stubbed Codex auth state (bypasses token refresh). */
function jwtWithClaims(claims = {}) {
  return [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims })
    ).toString("base64url"),
    "test-signature"
  ].join(".");
}

function installCodexAuth({ accessToken = jwtWithClaims(), refreshToken = "stub-refresh-token" } = {}) {
  const prevAuthFile = process.env.CODEX_AUTH_FILE;
  const prevAccessTok = process.env.CODEX_ACCESS_TOKEN;
  const prevRefreshTok = process.env.CODEX_REFRESH_TOKEN;
  const directory = mkdtempSync(path.join(tmpdir(), "bot-ai-auth-"));
  const file = path.join(directory, "auth.json");
  writeFileSync(
    file,
    `${JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: accessToken, refresh_token: refreshToken }
    }, null, 2)}\n`,
    { mode: 0o600 }
  );
  process.env.CODEX_AUTH_FILE = file;
  delete process.env.CODEX_ACCESS_TOKEN;
  delete process.env.CODEX_REFRESH_TOKEN;
  codexAuthTesting.reset();
  return {
    file,
    accessToken,
    refreshToken,
    restore() {
      codexAuthTesting.reset();
      if (prevAuthFile === undefined) delete process.env.CODEX_AUTH_FILE;
      else process.env.CODEX_AUTH_FILE = prevAuthFile;
      if (prevAccessTok === undefined) delete process.env.CODEX_ACCESS_TOKEN;
      else process.env.CODEX_ACCESS_TOKEN = prevAccessTok;
      if (prevRefreshTok === undefined) delete process.env.CODEX_REFRESH_TOKEN;
      else process.env.CODEX_REFRESH_TOKEN = prevRefreshTok;
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

/** Delegates Codex responses requests to the provided sseString (callable). */
function makeCodexFetchHandler(sseOrFn) {
  return async (url, init) => {
    if (url.includes("codex/responses")) {
      const sse = typeof sseOrFn === "function" ? await sseOrFn(url, init) : sseOrFn;
      return fakeOkResponseWithStream(sse);
    }
    throw new Error(`Unexpected URL in mock fetch: ${url}`);
  };
}

// Small helper to encode an SSE data event line.
function sseEvent(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

test("SSE terminal events settle without EOF and cancel the open connection", { timeout: 2000 }, async (t) => {
  for (const [parser, terminal, expectedError] of [
    [parseResponsesSseStream, { type: "response.completed", response: { output_text: "answer" } }],
    [parseResponsesSseStream, "[DONE]", "Codex stream ended before response.completed"],
    ...["response.failed", "response.incomplete", "error"].map((type) => [
      parseResponsesSseStream, { type, error: { message: "SENTINEL-secret" } }, `Codex stream failed (${type})`
    ]),
    [parseAnthropicSseStream, { type: "message_stop" }],
    [parseAnthropicSseStream, { type: "error", error: { message: "SENTINEL-secret" } }, "Anthropic stream failed (error)"]
  ]) {
    await t.test(`${parser.name}: ${terminal.type || terminal}`, async () => {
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
      if (expectedError) {
        await assert.rejects(parser(stream), { message: expectedError });
      } else {
        assert.equal(await parser(stream), terminal.type === "response.completed" ? "answer" : "");
      }
      assert.equal(cancelled, true);
      assert.equal(stream.locked, false);
    });
  }
});

for (const parser of [parseResponsesSseStream, parseAnthropicSseStream]) {
  test(`${parser.name}: heartbeats and partial frames cannot keep a stalled stream alive`, { timeout: 2000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let source;
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) { source = controller; },
      cancel() { cancelled = true; }
    });
    const result = assert.rejects(parser(stream), { message: "AI stream timed out waiting for an event" });
    t.mock.timers.tick(299_999);
    source.enqueue(new TextEncoder().encode(': keepalive\n\ndata: {"type":"ping"}\n\ndata: invalid\n\ndata: {"type":'));
    await setImmediate();
    assert.equal(cancelled, false);
    t.mock.timers.tick(1);
    await result;
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  });
}

test("SSE idle deadline resets on reasoning progress and excludes callback time", { timeout: 2000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let source;
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { source = controller; },
    cancel() { cancelled = true; }
  });
  const result = parseResponsesSseStream(stream, () => {
    t.mock.timers.tick(300_001);
    assert.equal(cancelled, false, "connector callbacks are outside the network idle deadline");
  });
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

test("SSE errors in an EOF tail propagate and release the reader", async () => {
  const stream = streamFromString('data: {"type":"error","error":{"message":"SENTINEL-secret"}}');
  await assert.rejects(parseAnthropicSseStream(stream), { message: "Anthropic stream failed (error)" });
  assert.equal(stream.locked, false);
});

for (const provider of ["codex", "anthropic"]) {
  test(`${provider}: aborts when response headers never arrive`, { timeout: 2000 }, async (t) => {
    const auth = installCodexAuth();
    t.after(() => auth.restore());
    const previousKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "stub-key";
    t.after(() => {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let signalStarted;
    const started = new Promise((resolve) => { signalStarted = resolve; });
    const fetchMock = installFetchMock((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      signalStarted();
    }));
    t.after(() => fetchMock.restore());
    const request = provider === "codex"
      ? callCodex("gpt-5", [{ role: "user", content: "hi" }], "sys", false)
      : callAnthropic("claude-test", [{ role: "user", content: "hi" }], "sys");
    const result = assert.rejects(request, { message: "AI request timed out waiting for response headers" });
    await started;
    t.mock.timers.tick(300_000);
    await result;
    assert.equal(fetchMock.calls.length, 1);
    assert.equal(fetchMock.calls[0].init.signal.aborted, true);
  });
}

const protocolPreamble = "[APP_CONTEXT_PROTOCOL_START]";
const userTurnDelimiter = "[APP_ORIGINAL_USER_TURN_FOLLOWS]";
process.env.TZ = "Asia/Seoul";
const timestamp = Date.UTC(2026, 11, 12, 5, 3, 5);
const sentAt = "[APP_USER_TURN_SENT_AT] Sat Dec 12 2026 14:03:05 GMT+0900 (Korean Standard Time)";

test("adds a static protocol preamble and assistant delimiter before every original user turn", () => {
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

  const marked = addOriginalUserTurnProtocol(context);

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
  assert.notStrictEqual(marked, context);
  assert.notStrictEqual(marked[6], context[1]);
  assert.notStrictEqual(marked[6].content, context[1].content);
  assert.notStrictEqual(marked[6].content[0], context[1].content[0]);
});

test("builds Codex input with standalone assistant delimiters and unchanged canonical content", () => {
  const context = [
    {
      role: "user",
      content: [
        { type: "input_text", text: "past" },
        { type: "input_image", image_url: "data:image/png;base64,YQ==" }
      ],
      timestamp
    },
    { role: "assistant", content: "answer" },
    {
      role: "user",
      content: [{ type: "input_image", image_url: "data:image/jpeg;base64,Yg==" }],
      timestamp
    }
  ];

  const result = toResponsesInput(context);

  assert.deepEqual(result.map(({ role }) => role), [
    "user", "assistant", "user", "user", "assistant", "assistant", "user", "user"
  ]);
  assert.equal(result[0].content, protocolPreamble);
  assert.equal(result[1].content, userTurnDelimiter);
  assert.equal(result[2].content, sentAt);
  assert.deepEqual(result[3].content, context[0].content);
  assert.equal(result[4].content, "answer");
  assert.equal(result[5].content, userTurnDelimiter);
  assert.equal(result[6].content, sentAt);
  assert.equal(result[7].content[0].image_url, "data:image/jpeg;base64,Yg==");
  assert.notStrictEqual(result[3].content[1], context[0].content[1]);
});

test("coalesces Anthropic messages while keeping the delimiter as the final assistant text block", () => {
  const context = [
    {
      role: "user",
      content: [{ type: "input_image", image_url: "data:image/png;base64,YQ==" }],
      timestamp
    },
    {
      role: "user",
      content: [
        { type: "input_text", text: "current" },
        { type: "input_image", image_url: "data:image/webp;base64,Yg==" }
      ],
      timestamp
    },
    { role: "assistant", content: "answer" }
  ];

  const result = toAnthropicMessages(context);

  assert.deepEqual(result, [
    {
      role: "user",
      content: [{ type: "text", text: protocolPreamble }]
    },
    { role: "assistant", content: [{ type: "text", text: userTurnDelimiter }] },
    {
      role: "user",
      content: [
        { type: "text", text: sentAt },
        {
          type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" }
        }
      ]
    },
    { role: "assistant", content: [{ type: "text", text: userTurnDelimiter }] },
    {
      role: "user",
      content: [
        { type: "text", text: sentAt },
        { type: "text", text: "current" },
        { type: "image", source: { type: "base64", media_type: "image/webp", data: "Yg==" } }
      ]
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "answer" }
      ]
    }
  ]);
  assert.notStrictEqual(result[2].content[1], context[0].content[0]);
  assert.notStrictEqual(result[2].content[1].source, context[0].content[0]);
});

test("coalesces a real Anthropic assistant turn with the following structural delimiter", () => {
  const result = toAnthropicMessages([
    { role: "user", content: "past", timestamp },
    { role: "assistant", content: "answer" },
    { role: "user", content: "current", timestamp }
  ]);

  assert.deepEqual(result[3], {
    role: "assistant",
    content: [
      { type: "text", text: "answer" },
      { type: "text", text: userTurnDelimiter }
    ]
  });
  assert.deepEqual(result[4], {
    role: "user",
    content: [{ type: "text", text: sentAt }, { type: "text", text: "current" }]
  });
});

test("accepts only anchored standard base64 data URLs for Anthropic supported image MIME types", () => {
  for (const mediaType of ["image/jpeg", "image/png", "image/gif", "image/webp"]) {
    assert.deepEqual(parseAnthropicImageDataUrl(`data:${mediaType};base64,YWJjZA==`), {
      mediaType,
      data: "YWJjZA=="
    });
  }

  for (const invalid of [
    "data:image/png;base64,",
    "data:image/png;base64,YQ=",
    "data:image/png;base64,YQ===",
    "data:image/png;base64,Y=Q=",
    "data:image/png;base64,Y Q==",
    "data:image/png;base64,YQ-_",
    "data:image/png;charset=utf-8;base64,YQ==",
    "data:image/avif;base64,YQ==",
    "data:image/PNG;base64,YQ==",
    "prefixdata:image/png;base64,YQ==",
    "data:image/png;base64,YQ==trailing"
  ]) {
    assert.throws(() => parseAnthropicImageDataUrl(invalid), /Invalid Anthropic image data URL/);
  }
});

// ---------------------------------------------------------------------------
// callCodex: body.tools shape tests (A, B, C)
// ---------------------------------------------------------------------------

test("callCodex reuses a valid access token without refreshing", async () => {
  const accessToken = jwtWithClaims();
  const authStub = installCodexAuth({ accessToken });
  const fetchMock = installFetchMock(async (url, init) => {
    assert.ok(url.includes("codex/responses"), `unexpected request: ${url}`);
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    return fakeOkResponseWithStream(
      sseEvent({ type: "response.output_text.delta", delta: "ready" })
    );
  });

  try {
    assert.equal(
      await callCodex("gpt-5", [{ role: "user", content: "hello" }], "sys", false),
      "ready"
    );
    assert.equal(fetchMock.calls.filter(({ url }) => url.includes("auth.openai.com")).length, 0);
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("callCodex persists a refreshed auth bundle before retrying a 401 response", async () => {
  const oldAccessToken = jwtWithClaims({ marker: "old" });
  const nextAccessToken = jwtWithClaims({ marker: "next" });
  const authStub = installCodexAuth({ accessToken: oldAccessToken, refreshToken: "old-refresh" });
  let responseCalls = 0;
  let oauthCalls = 0;
  const fetchMock = installFetchMock(async (url, init) => {
    if (url.includes("auth.openai.com")) {
      oauthCalls++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: nextAccessToken,
          refresh_token: "next-refresh"
        })
      };
    }
    if (url.includes("codex/responses")) {
      responseCalls++;
      if (responseCalls === 1) {
        assert.equal(init.headers.Authorization, `Bearer ${oldAccessToken}`);
        return { ok: false, status: 401, text: async () => "unauthorized" };
      }
      const stored = JSON.parse(readFileSync(authStub.file, "utf8"));
      assert.equal(stored.tokens.access_token, nextAccessToken);
      assert.equal(stored.tokens.refresh_token, "next-refresh");
      assert.equal(init.headers.Authorization, `Bearer ${nextAccessToken}`);
      return fakeOkResponseWithStream(
        sseEvent({ type: "response.output_text.delta", delta: "retried" })
      );
    }
    throw new Error(`unexpected request: ${url}`);
  });

  try {
    assert.equal(
      await callCodex("gpt-5", [{ role: "user", content: "hello" }], "sys", false),
      "retried"
    );
    assert.equal(oauthCalls, 1);
    assert.equal(responseCalls, 2);
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("callCodex does not refresh again when the retried request is also unauthorized", async () => {
  const oldAccessToken = jwtWithClaims({ marker: "old" });
  const nextAccessToken = jwtWithClaims({ marker: "next" });
  const authStub = installCodexAuth({ accessToken: oldAccessToken, refreshToken: "old-refresh" });
  let responseCalls = 0;
  let oauthCalls = 0;
  const fetchMock = installFetchMock(async (url) => {
    if (url.includes("auth.openai.com")) {
      oauthCalls++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: nextAccessToken,
          refresh_token: "next-refresh"
        })
      };
    }
    responseCalls++;
    return { ok: false, status: responseCalls === 1 ? 401 : 403, text: async () => "denied" };
  });

  try {
    await assert.rejects(
      callCodex("gpt-5", [{ role: "user", content: "hello" }], "sys", false),
      /Codex authentication failed \(model=gpt-5, HTTP 403\)/
    );
    assert.equal(oauthCalls, 1);
    assert.equal(responseCalls, 2);
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("callCodex never exposes auth response bodies or header values in errors and debug output", async () => {
  const previousDebug = process.env.CODEX_SSE_DEBUG;
  const originalStderrWrite = process.stderr.write;
  const originalConsole = {
    error: console.error,
    log: console.log,
    warn: console.warn
  };
  const diagnostics = [];
  process.env.CODEX_SSE_DEBUG = "1";
  process.stderr.write = (chunk) => {
    diagnostics.push(String(chunk));
    return true;
  };
  console.error = (...args) => diagnostics.push(args.map(String).join(" "));
  console.log = (...args) => diagnostics.push(args.map(String).join(" "));
  console.warn = (...args) => diagnostics.push(args.map(String).join(" "));

  try {
    for (const responseFormat of ["json", "text"]) {
      diagnostics.length = 0;
      const oldAccessToken = jwtWithClaims({
        chatgpt_account_id: "OLD_ACCOUNT_SENTINEL",
        marker: "OLD_ACCESS_SENTINEL"
      }).replace(/test-signature$/, "OLD_ACCESS_SENTINEL");
      const nextAccessToken = jwtWithClaims({ marker: "NEW_ACCESS_SENTINEL" })
        .replace(/test-signature$/, "NEW_ACCESS_SENTINEL");
      const sentinels = [
        oldAccessToken,
        nextAccessToken,
        "OLD_REFRESH_SENTINEL",
        "NEW_REFRESH_SENTINEL",
        "OLD_ACCOUNT_SENTINEL",
        "NEW_ACCOUNT_SENTINEL"
      ];
      const reflected = sentinels.join("|");
      const authStub = installCodexAuth({
        accessToken: oldAccessToken,
        refreshToken: "OLD_REFRESH_SENTINEL"
      });
      let responseCalls = 0;
      let authBodyReads = 0;
      const fetchMock = installFetchMock(async (url) => {
        if (url.includes("auth.openai.com")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              access_token: nextAccessToken,
              refresh_token: "NEW_REFRESH_SENTINEL",
              account_id: "NEW_ACCOUNT_SENTINEL"
            })
          };
        }
        responseCalls++;
        const status = responseCalls === 1 ? 401 : 403;
        return {
          ok: false,
          status,
          headers: new Map([
            ["content-type", responseFormat === "json" ? "application/json" : "text/plain"],
            ["x-reflected-credentials", reflected]
          ]),
          text: async () => {
            authBodyReads++;
            return responseFormat === "json"
              ? JSON.stringify({ error: { message: reflected } })
              : reflected;
          }
        };
      });

      try {
        let caught;
        try {
          await callCodex("gpt-5", [{ role: "user", content: "hello" }], "sys", false);
        } catch (error) {
          caught = error;
        }
        assert.ok(caught);
        assert.equal(caught.message, "Codex authentication failed (model=gpt-5, HTTP 403)");
        assert.equal(authBodyReads, 0, "authentication error bodies must not be read");

        const observableOutput = [caught.message, caught.stack, ...diagnostics].join("\n");
        for (const sentinel of sentinels) {
          assert.equal(
            observableOutput.includes(sentinel),
            false,
            `${responseFormat} authentication failure exposed ${sentinel}`
          );
        }
        assert.match(observableOutput, /header_names=\["content-type"\]/);
      } finally {
        fetchMock.restore();
        authStub.restore();
      }
    }
  } finally {
    if (previousDebug === undefined) delete process.env.CODEX_SSE_DEBUG;
    else process.env.CODEX_SSE_DEBUG = previousDebug;
    process.stderr.write = originalStderrWrite;
    console.error = originalConsole.error;
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
  }
});

test("callCodex never exposes non-ok response bodies or header values in errors and debug output", async () => {
  const previousDebug = process.env.CODEX_SSE_DEBUG;
  const originalStderrWrite = process.stderr.write;
  const originalConsole = {
    error: console.error,
    log: console.log,
    warn: console.warn
  };
  const diagnostics = [];
  process.env.CODEX_SSE_DEBUG = "1";
  process.stderr.write = (chunk) => {
    diagnostics.push(String(chunk));
    return true;
  };
  console.error = (...args) => diagnostics.push(args.map(String).join(" "));
  console.log = (...args) => diagnostics.push(args.map(String).join(" "));
  console.warn = (...args) => diagnostics.push(args.map(String).join(" "));

  try {
    for (const status of [400, 429, 500]) {
      for (const responseFormat of ["json", "text"]) {
        diagnostics.length = 0;
        const accessToken = jwtWithClaims({
          chatgpt_account_id: "NON_OK_ACCOUNT_SENTINEL",
          marker: "NON_OK_ACCESS_SENTINEL"
        }).replace(/test-signature$/, "NON_OK_ACCESS_SENTINEL");
        const sentinels = [
          accessToken,
          "NON_OK_REFRESH_SENTINEL",
          "NON_OK_ACCOUNT_SENTINEL"
        ];
        const reflected = sentinels.join("|");
        const authStub = installCodexAuth({
          accessToken,
          refreshToken: "NON_OK_REFRESH_SENTINEL"
        });
        let bodyReads = 0;
        const fetchMock = installFetchMock(async (url) => {
          assert.ok(url.includes("codex/responses"));
          return {
            ok: false,
            status,
            headers: new Map([
              ["content-type", responseFormat === "json" ? "application/json" : "text/plain"],
              ["x-reflected-credentials", reflected]
            ]),
            text: async () => {
              bodyReads++;
              return responseFormat === "json"
                ? JSON.stringify({ error: { message: reflected } })
                : reflected;
            }
          };
        });

        try {
          let caught;
          try {
            await callCodex("gpt-5", [{ role: "user", content: "hello" }], "sys", false);
          } catch (error) {
            caught = error;
          }
          assert.ok(caught);
          assert.equal(
            caught.message,
            status === 429
              ? "[codex] rate limited on model=gpt-5: HTTP 429"
              : `Codex request failed (model=gpt-5, HTTP ${status})`
          );
          assert.equal(bodyReads, 0, "Codex non-ok response bodies must not be read");

          const observableOutput = [caught.message, caught.stack, ...diagnostics].join("\n");
          for (const sentinel of sentinels) {
            assert.equal(
              observableOutput.includes(sentinel),
              false,
              `${status} ${responseFormat} response exposed ${sentinel}`
            );
          }
          assert.match(observableOutput, /header_names=\["content-type"\]/);
        } finally {
          fetchMock.restore();
          authStub.restore();
        }
      }
    }
  } finally {
    if (previousDebug === undefined) delete process.env.CODEX_SSE_DEBUG;
    else process.env.CODEX_SSE_DEBUG = previousDebug;
    process.stderr.write = originalStderrWrite;
    console.error = originalConsole.error;
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
  }
});

test("tool follow-up authentication failures do not expose reflected credentials through console", async () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.map(String).join(" "));

  try {
    for (const responseFormat of ["json", "text"]) {
      warnings.length = 0;
      const oldAccessToken = jwtWithClaims({
        chatgpt_account_id: "TOOL_OLD_ACCOUNT_SENTINEL",
        marker: "TOOL_OLD_ACCESS_SENTINEL"
      }).replace(/test-signature$/, "TOOL_OLD_ACCESS_SENTINEL");
      const nextAccessToken = jwtWithClaims({ marker: "TOOL_NEW_ACCESS_SENTINEL" })
        .replace(/test-signature$/, "TOOL_NEW_ACCESS_SENTINEL");
      const sentinels = [
        oldAccessToken,
        nextAccessToken,
        "TOOL_OLD_REFRESH_SENTINEL",
        "TOOL_NEW_REFRESH_SENTINEL",
        "TOOL_OLD_ACCOUNT_SENTINEL",
        "TOOL_NEW_ACCOUNT_SENTINEL"
      ];
      const reflected = sentinels.join("|");
      const authStub = installCodexAuth({
        accessToken: oldAccessToken,
        refreshToken: "TOOL_OLD_REFRESH_SENTINEL"
      });
      let responseCalls = 0;
      const fetchMock = installFetchMock(async (url) => {
        if (url.includes("auth.openai.com")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              access_token: nextAccessToken,
              refresh_token: "TOOL_NEW_REFRESH_SENTINEL",
              account_id: "TOOL_NEW_ACCOUNT_SENTINEL"
            })
          };
        }
        responseCalls++;
        if (responseCalls === 1) {
          return fakeOkResponseWithStream(
            sseEvent({ type: "response.output_text.delta", delta: "partial" }) +
            sseEvent({
              type: "response.output_item.done",
              item: {
                type: "function_call",
                id: "fc-sensitive",
                call_id: "call-sensitive",
                name: "attach_file",
                arguments: JSON.stringify({ filename: "safe.txt", content: "safe" })
              }
            })
          );
        }
        return {
          ok: false,
          status: responseCalls === 2 ? 401 : 403,
          headers: new Map([["x-reflected-credentials", reflected]]),
          text: async () => responseFormat === "json"
            ? JSON.stringify({ error: { message: reflected } })
            : reflected
        };
      });

      try {
        await assert.rejects(
          callCodex(
            "gpt-5",
            [{ role: "user", content: "create a file" }],
            "sys",
            false,
            undefined,
            { onFile: async () => {} }
          ),
          { message: "Codex authentication failed (model=gpt-5, HTTP 403)" }
        );
        const consoleOutput = warnings.join("\n");
        assert.match(consoleOutput, /Codex authentication failed \(model=gpt-5, HTTP 403\)/);
        for (const sentinel of sentinels) {
          assert.equal(
            consoleOutput.includes(sentinel),
            false,
            `${responseFormat} authentication failure exposed ${sentinel}`
          );
        }
      } finally {
        fetchMock.restore();
        authStub.restore();
      }
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("tool follow-up round uses the latest access token and account snapshot", async () => {
  const oldAccessToken = jwtWithClaims({ chatgpt_account_id: "old-account" });
  const nextAccessToken = jwtWithClaims({ marker: "next" });
  const authStub = installCodexAuth({ accessToken: oldAccessToken, refreshToken: "old-refresh" });
  let oauthCalls = 0;
  let primaryCalls = 0;
  let secondaryCalls = 0;
  const fetchMock = installFetchMock(async (url, init) => {
    if (url.includes("auth.openai.com")) {
      oauthCalls++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: nextAccessToken,
          refresh_token: "next-refresh",
          account_id: "next-account"
        })
      };
    }

    const body = JSON.parse(init.body);
    const isSecondary = JSON.stringify(body.input).includes("secondary refresh request");
    if (isSecondary) {
      secondaryCalls++;
      if (secondaryCalls === 1) {
        assert.equal(init.headers.Authorization, `Bearer ${oldAccessToken}`);
        return { ok: false, status: 401, text: async () => "unauthorized" };
      }
      assert.equal(init.headers.Authorization, `Bearer ${nextAccessToken}`);
      assert.equal(init.headers["ChatGPT-Account-Id"], "next-account");
      return fakeOkResponseWithStream(
        sseEvent({ type: "response.output_text.delta", delta: "refreshed" })
      );
    }

    primaryCalls++;
    if (primaryCalls === 1) {
      assert.equal(init.headers.Authorization, `Bearer ${oldAccessToken}`);
      assert.equal(init.headers["ChatGPT-Account-Id"], "old-account");
      return fakeOkResponseWithStream(
        sseEvent({ type: "response.output_text.delta", delta: "preparing" }) +
        sseEvent({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            id: "fc-refresh",
            call_id: "call-refresh",
            name: "attach_file",
            arguments: JSON.stringify({ filename: "result.txt", content: "content" })
          }
        })
      );
    }
    assert.equal(init.headers.Authorization, `Bearer ${nextAccessToken}`);
    assert.equal(init.headers["ChatGPT-Account-Id"], "next-account");
    return fakeOkResponseWithStream(
      sseEvent({ type: "response.output_text.delta", delta: "finished" })
    );
  });

  try {
    const result = await callCodex(
      "gpt-5",
      [{ role: "user", content: "primary file request" }],
      "sys",
      false,
      undefined,
      {
        onFile: async () => {
          assert.equal(
            await callCodex(
              "gpt-5",
              [{ role: "user", content: "secondary refresh request" }],
              "sys",
              false
            ),
            "refreshed"
          );
        }
      }
    );
    assert.equal(result, "preparing\nfinished");
    assert.equal(oauthCalls, 1);
    assert.equal(primaryCalls, 2);
    assert.equal(secondaryCalls, 2);
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("an old-token 401 reuses credentials refreshed by another request without another OAuth call", async () => {
  const oldAccessToken = jwtWithClaims({ chatgpt_account_id: "old-account" });
  const nextAccessToken = jwtWithClaims({ marker: "next" });
  const authStub = installCodexAuth({ accessToken: oldAccessToken, refreshToken: "old-refresh" });
  let oauthCalls = 0;
  let primaryCalls = 0;
  let secondaryCalls = 0;
  let releasePrimary;
  let markPrimaryStarted;
  const primaryStarted = new Promise((resolve) => {
    markPrimaryStarted = resolve;
  });
  const fetchMock = installFetchMock(async (url, init) => {
    if (url.includes("auth.openai.com")) {
      oauthCalls++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: nextAccessToken,
          refresh_token: "next-refresh",
          account_id: "next-account"
        })
      };
    }

    const body = JSON.parse(init.body);
    const isPrimary = JSON.stringify(body.input).includes("delayed primary request");
    if (isPrimary) {
      primaryCalls++;
      if (primaryCalls === 1) {
        assert.equal(init.headers.Authorization, `Bearer ${oldAccessToken}`);
        markPrimaryStarted();
        return new Promise((resolve) => {
          releasePrimary = () => resolve({
            ok: false,
            status: 401,
            text: async () => "unauthorized"
          });
        });
      }
      assert.equal(init.headers.Authorization, `Bearer ${nextAccessToken}`);
      assert.equal(init.headers["ChatGPT-Account-Id"], "next-account");
      return fakeOkResponseWithStream(
        sseEvent({ type: "response.output_text.delta", delta: "primary retried" })
      );
    }

    secondaryCalls++;
    if (secondaryCalls === 1) {
      assert.equal(init.headers.Authorization, `Bearer ${oldAccessToken}`);
      return { ok: false, status: 401, text: async () => "unauthorized" };
    }
    assert.equal(init.headers.Authorization, `Bearer ${nextAccessToken}`);
    return fakeOkResponseWithStream(
      sseEvent({ type: "response.output_text.delta", delta: "secondary retried" })
    );
  });

  try {
    const primary = callCodex(
      "gpt-5",
      [{ role: "user", content: "delayed primary request" }],
      "sys",
      false
    );
    await primaryStarted;
    assert.equal(
      await callCodex(
        "gpt-5",
        [{ role: "user", content: "secondary request" }],
        "sys",
        false
      ),
      "secondary retried"
    );
    releasePrimary();
    assert.equal(await primary, "primary retried");
    assert.equal(oauthCalls, 1);
    assert.equal(primaryCalls, 2);
    assert.equal(secondaryCalls, 2);
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("callCodex sends the account header only when credentials include an account ID", async () => {
  for (const accountId of ["account-123", undefined]) {
    const accessToken = jwtWithClaims(accountId ? { chatgpt_account_id: accountId } : {});
    const authStub = installCodexAuth({ accessToken });
    let headers;
    const fetchMock = installFetchMock(async (url, init) => {
      assert.ok(url.includes("codex/responses"));
      headers = init.headers;
      return fakeOkResponseWithStream(
        sseEvent({ type: "response.output_text.delta", delta: "ok" })
      );
    });

    try {
      await callCodex("gpt-5", [{ role: "user", content: "hello" }], "sys", false);
      if (accountId) {
        assert.equal(headers["ChatGPT-Account-Id"], accountId);
      } else {
        assert.equal(Object.hasOwn(headers, "ChatGPT-Account-Id"), false);
      }
    } finally {
      fetchMock.restore();
      authStub.restore();
    }
  }
});

test("(A) callCodex default body matches codex-rs shape (tools:[], tool_choice, include, cache key)", async () => {
  const authStub = installCodexAuth();
  let capturedInit;
  const fetchMock = installFetchMock(
    makeCodexFetchHandler(async (url, init) => {
      if (url.includes("codex/responses")) {
        capturedInit = init;
      }
      return sseEvent({ type: "response.output_text.delta", delta: "hi" });
    })
  );

  try {
    const result = await callCodex(
      "gpt-5",
      [{ role: "user", content: "hello" }],
      "sys",
      false, // webSearch
      undefined, // onDelta
      {} // options (no imageGeneration)
    );
    assert.equal(result, "hi");

    const parsed = JSON.parse(capturedInit.body);
    assert.deepEqual(parsed.tools, [], "tools must be present as empty array");
    assert.equal(parsed.tool_choice, "auto");
    assert.equal(parsed.parallel_tool_calls, false);
    assert.deepEqual(parsed.include, []);
    assert.equal(typeof parsed.prompt_cache_key, "string");
    assert.equal(parsed.store, false);
    assert.equal(parsed.stream, true);

    // Required streaming + auth headers to keep the SSE connection alive.
    assert.equal(capturedInit.headers.Accept, "text/event-stream");
    assert.equal(capturedInit.headers.originator, "codex_cli_rs");
    assert.equal(typeof capturedInit.headers.session_id, "string");
    assert.equal(typeof capturedInit.headers["x-client-request-id"], "string");
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("callCodex imageGeneration=true exposes the image function tool", async () => {
  const authStub = installCodexAuth();
  let capturedBody;
  const fetchMock = installFetchMock(
    makeCodexFetchHandler(async (url, init) => {
      if (url.includes("codex/responses")) capturedBody = init.body;
      return sseEvent({ type: "response.output_text.delta", delta: "ok" });
    })
  );

  try {
    await callCodex(
      "gpt-5",
      [{ role: "user", content: "draw a cat" }],
      "sys",
      false,
      undefined,
      { imageGeneration: true }
    );
    const parsed = JSON.parse(capturedBody);
    assert.ok(Array.isArray(parsed.tools), "tools must be present as array");
    assert.equal(parsed.tools.length, 1);
    assert.equal(parsed.tools[0].type, "function");
    assert.equal(parsed.tools[0].name, "generate_image");
    assert.ok(parsed.tools[0].parameters.properties.gif);
    assert.deepEqual(parsed.include, ["reasoning.encrypted_content"]);
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("(C) callCodex webSearch=true && imageGeneration=true keeps both tools", async () => {
  const authStub = installCodexAuth();
  let capturedBody;
  const fetchMock = installFetchMock(
    makeCodexFetchHandler(async (url, init) => {
      if (url.includes("codex/responses")) capturedBody = init.body;
      return sseEvent({ type: "response.output_text.delta", delta: "ok" });
    })
  );

  try {
    await callCodex(
      "gpt-5",
      [{ role: "user", content: "search + draw" }],
      "sys",
      true, // webSearch
      undefined,
      { imageGeneration: true }
    );
    const parsed = JSON.parse(capturedBody);
    assert.equal(parsed.tools.length, 2);
    assert.deepEqual(parsed.tools[0], { type: "web_search" });
    assert.equal(parsed.tools[1].name, "generate_image");
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("(G) createAiResponse: text-only streaming returns the text string (backward compat)", async () => {
  const authStub = installCodexAuth();
  const fetchMock = installFetchMock(
    makeCodexFetchHandler(
      sseEvent({ type: "response.output_text.delta", delta: "hello from model" })
    )
  );

  try {
    const result = await createAiResponse(
      [{ role: "user", content: "hi" }],
      { models: [{ provider: "codex", name: "gpt-5" }], emptyRetryCount: 0 }
    );
    assert.equal(typeof result, "string");
    assert.equal(result, "hello from model");
  } finally {
    fetchMock.restore();
    authStub.restore();
  }
});

test("createAiResponse forwards explicit reasoning effort and omits reasoning when unset", async (t) => {
  const authStub = installCodexAuth();
  t.after(() => authStub.restore());
  const fetchMock = installFetchMock(makeCodexFetchHandler(
    sseEvent({ type: "response.output_text.delta", delta: "answer" })
  ));
  t.after(() => fetchMock.restore());

  for (const effort of [undefined, "none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(await createAiResponse([{ role: "user", content: "hello" }], {
      models: [{ provider: "codex", name: "gpt-test" }],
      reasoningEffort: effort
    }), "answer");
    const body = JSON.parse(fetchMock.calls.at(-1).init.body);
    if (effort === undefined) {
      assert.equal(Object.hasOwn(body, "reasoning"), false);
    } else {
      assert.deepEqual(body.reasoning, { effort });
    }
  }
});

test("(I) createAiResponse: empty text AND no images triggers emptyRetryCount retries", async () => {
  const authStub = installCodexAuth();
  let requestCount = 0;
  const fetchMock = installFetchMock(
    makeCodexFetchHandler(async (url) => {
      if (url.includes("codex/responses")) requestCount++;
      return "";
    })
  );

  // Silence the expected "empty response" warn spam.
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const retries = 2;
    const result = await createAiResponse(
      [{ role: "user", content: "nothing" }],
      {
        models: [{ provider: "codex", name: "gpt-5" }],
        emptyRetryCount: retries
      }
    );
    assert.equal(result, "");
    // Retries = emptyRetryCount, so total attempts = emptyRetryCount + 1.
    assert.equal(
      requestCount,
      retries + 1,
      `expected ${retries + 1} total attempts, saw ${requestCount}`
    );
  } finally {
    console.warn = origWarn;
    fetchMock.restore();
    authStub.restore();
  }
});

test("a rate-limited Codex model falls back to Anthropic, which skips image generation", async (t) => {
  const auth = installCodexAuth();
  t.after(() => auth.restore());
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "stub-anthropic-key";

  // Anthropic SSE: content_block_delta events with text_delta.
  const anthropicSse =
    `data: ${JSON.stringify({
      type: "content_block_delta",
      delta: { type: "text_delta", text: "hello" }
    })}\n\n` +
    `data: ${JSON.stringify({
      type: "content_block_delta",
      delta: { type: "text_delta", text: " world" }
    })}\n\n`;

  const fetchMock = installFetchMock(async (url, init) => {
    if (url.includes("codex/responses")) return new Response(null, { status: 429 });
    if (url.includes("api.anthropic.com")) {
      assert.equal(Object.hasOwn(JSON.parse(init.body), "reasoning"), false);
      return fakeOkResponseWithStream(anthropicSse, "message_stop");
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const origWarn = console.warn;
  const warnCalls = [];
  console.warn = (...args) => warnCalls.push(args);

  const onImageCalls = [];
  try {
    const result = await createAiResponse(
      [{ role: "user", content: "hi" }],
      {
        models: [
          { provider: "codex", name: "gpt-test" },
          { provider: "anthropic", name: "claude-sonnet-4-5" }
        ],
        reasoningEffort: "high",
        imageGeneration: true,
        onImage: (...args) => onImageCalls.push(args),
        emptyRetryCount: 0
      }
    );
    assert.equal(result, "hello world", "Anthropic text must stream through");
    assert.deepEqual(fetchMock.calls.map(({ init }) => JSON.parse(init.body).model), ["gpt-test", "claude-sonnet-4-5"]);
    assert.equal(onImageCalls.length, 0, "onImage must not fire on anthropic path");

    const ignoredMsgs = warnCalls
      .map((c) => String(c[0] || ""))
      .filter((m) => m.includes("imageGeneration ignored for anthropic"));
    assert.equal(
      ignoredMsgs.length,
      1,
      `expected exactly 1 'imageGeneration ignored' warn, saw ${ignoredMsgs.length}`
    );
  } finally {
    console.warn = origWarn;
    fetchMock.restore();
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }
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
  test(`Codex ${format} generation preserves bytes, progress, reasoning, and image-only success${interrupted ? " after interrupted arguments" : ""}`, async (t) => {
    const auth = installCodexAuth({ accessToken: jwtWithClaims({
      "https://api.openai.com/auth": { chatgpt_account_id: "image-account" }
    }) });
    t.after(() => auth.restore());
    const reasoning = { type: "reasoning", id: "reasoning-image", encrypted_content: "encrypted", summary: [] };
    const call = imageCall("image-call", { prompt: "A bouncing ball", ...(gif ? { gif } : {}) });
    let responseCalls = 0;
    let imageCalls = 0;
    const images = [];
    const events = [];
    const mock = installFetchMock(async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(init.headers.Authorization, `Bearer ${auth.accessToken}`);
      assert.equal(init.headers["ChatGPT-Account-Id"], "image-account");
      if (url.endsWith("/images/generations")) {
        imageCalls++;
        assert.equal(events.length, 1);
        assert.equal(events[0].type, "image_generation.started");
        assert.deepEqual(body, {
          model: imageGenerationModel ?? "gpt-image-2.6-sunburst", prompt: "A bouncing ball", quality: "auto", size: "auto", background: "opaque",
          ...(gif ? { output_format: "gif", ...gif } : {})
        });
        assert.equal(init.headers.Accept, "application/json");
        assert.equal(typeof init.headers["x-codex-image-turn-id"], "string");
        return Response.json({ data: [{ b64_json: buffer.toString("base64") }] });
      }
      assert.ok(url.endsWith("/codex/responses"));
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
        return fakeOkResponseWithStream(
          sseEvent({ type: "response.output_text.delta", delta: prefix }) +
          sseEvent({ type: "response.output_item.done", item: reasoning }) +
          sseEvent({ type: "response.output_item.added", item: call }) +
          sseEvent({ type: "response.output_item.done", item: call })
        );
      }
      assert.equal(responseCalls, interrupted ? 3 : 2);
      assert.deepEqual(body.input.find((item) => item.type === "reasoning"), reasoning);
      assert.deepEqual(body.input.find((item) => item.type === "function_call"), call);
      const output = body.input.find((item) => item.type === "function_call_output");
      assert.equal(output.call_id, call.call_id);
      assert.deepEqual(output.output[0], { type: "input_image", image_url: `data:image/${format};base64,${buffer.toString("base64")}` });
      assert.equal(output.output[1].type, "input_text");
      return fakeOkResponseWithStream("");
    });
    t.after(() => mock.restore());
    const result = await createAiResponse([{ role: "user", content: "Draw a ball" }], {
      models: [{ provider: "codex", name: "gpt-test" }], imageGeneration: true, emptyRetryCount: 2,
      imageGenerationModel,
      onImage: (buffer, meta) => images.push({ buffer, ...meta }),
      onImageEvent: (event) => events.push(event)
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

test("Codex edits recent attachments and then the generated still image", async (t) => {
  const auth = installCodexAuth();
  t.after(() => auth.restore());
  const urls = ["old", "one", "two"].map((value) => `data:image/png;base64,${Buffer.from(value).toString("base64")}`);
  let responses = 0;
  const edits = [];
  const mock = installFetchMock(async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/images/edits")) {
      edits.push(body);
      return Response.json({ data: [{ b64_json: (edits.length === 1 ? pngImage : animatedGif).toString("base64") }] });
    }
    assert.ok(url.endsWith("/codex/responses"));
    responses++;
    if (responses < 3) {
      return fakeOkResponseWithStream(sseEvent({ type: "response.output_item.done", item: imageCall(`edit-${responses}`, {
        prompt: "Combine the references", num_last_images_to_include: responses === 1 ? 2 : 1,
        ...(responses === 2 ? { gif: {}, transparent_background: true } : {})
      }) }));
    }
    return fakeOkResponseWithStream(sseEvent({ type: "response.output_text.delta", delta: "Edited twice." }));
  });
  t.after(() => mock.restore());
  const seen = [];
  const result = await createAiResponse([
    { role: "user", content: [{ type: "input_image", image_url: urls[0] }] },
    { role: "assistant", content: "Old image" },
    { role: "user", content: [{ type: "input_text", text: "Combine these" }, ...urls.slice(1).map((image_url) => ({ type: "input_image", image_url }))] }
  ], { models: [{ provider: "codex", name: "gpt-test" }], imageGeneration: true, imageGenerationModel: "custom-edit-model", onImage: (buffer, meta) => seen.push(meta.format) });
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

test("Codex image errors return tool results without restarting image generation", async (t) => {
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
    { args: { prompt: "draw", gif: {} }, status: 400, response: { detail: "GIF output is not enabled for this request." }, error: /GIF output is not enabled.*Do not retry/ },
    { args: { prompt: "draw", gif: {} }, status: 400, response: { detail: "SENTINEL-image-error-secret" }, error: /HTTP 400/ },
    { args: { prompt: "draw" }, status: 429, error: /HTTP 429/, emptyFinal: true },
    { args: { prompt: "draw" }, status: 429, error: /HTTP 429/, followupFailure: true },
    { args: { prompt: "draw" }, throwOnImage: true, error: /deliver/ }
  ];
  for (const scenario of cases) {
    await t.test(scenario.error.toString(), async (t) => {
      const auth = installCodexAuth();
      t.after(() => auth.restore());
      let responses = 0;
      let imageRequests = 0;
      const mock = installFetchMock(async (url, init) => {
        if (url.endsWith("/images/generations")) {
          imageRequests++;
          return Response.json(scenario.response ?? { data: [{ b64_json: pngImage.toString("base64") }] }, { status: scenario.status || 200 });
        }
        assert.ok(url.endsWith("/codex/responses"));
        responses++;
        if (responses === 1) return fakeOkResponseWithStream(sseEvent({ type: "response.output_item.done", item: imageCall("bad-image", scenario.args) }));
        assert.equal(responses, 2);
        const output = JSON.parse(init.body).input.find((item) => item.type === "function_call_output").output;
        assert.match(output, scenario.error);
        assert.doesNotMatch(output, /SENTINEL-image-error-secret/);
        if (scenario.followupFailure) throw new TypeError("fetch failed");
        return fakeOkResponseWithStream(sseEvent({ type: "response.output_text.delta", delta: scenario.emptyFinal ? "" : "Could not generate the image." }));
      });
      t.after(() => mock.restore());
      const result = createAiResponse([{ role: "user", content: scenario.context ?? "Draw" }], {
        models: [{ provider: "codex", name: "gpt-test" }], imageGeneration: true,
        onImage: () => { if (scenario.throwOnImage) throw new Error("delivery failed"); else assert.fail("Unexpected delivery"); }
      });
      if (scenario.followupFailure) await assert.rejects(result, /fetch failed/);
      else assert.equal(await result, scenario.emptyFinal ? "" : "Could not generate the image.");
      assert.equal(imageRequests, scenario.response || scenario.status || scenario.throwOnImage ? 1 : 0);
    });
  }
});

test("Codex image auth refresh reaches follow-up and progress callback failures are isolated", async (t) => {
  const auth = installCodexAuth();
  t.after(() => auth.restore());
  const refreshedToken = jwtWithClaims({ sub: "refreshed" });
  let responses = 0;
  let images = 0;
  let refreshes = 0;
  const mock = installFetchMock(async (url, init) => {
    if (url.includes("auth.openai.com")) {
      refreshes++;
      return Response.json({ access_token: refreshedToken, refresh_token: "new-refresh", expires_in: 3600 });
    }
    if (url.endsWith("/images/generations")) {
      images++;
      assert.equal(init.headers.Authorization, `Bearer ${images === 1 ? auth.accessToken : refreshedToken}`);
      return images === 1 ? Response.json({}, { status: 401 }) : Response.json({ data: [{ b64_json: pngImage.toString("base64") }] });
    }
    responses++;
    if (responses === 1) return fakeOkResponseWithStream(sseEvent({ type: "response.output_item.done", item: imageCall("refresh-image", { prompt: "Draw" }) }));
    assert.equal(init.headers.Authorization, `Bearer ${refreshedToken}`);
    return fakeOkResponseWithStream(sseEvent({ type: "response.output_text.delta", delta: "Done." }));
  });
  t.after(() => mock.restore());
  assert.equal(await callCodex("gpt-test", [{ role: "user", content: "Draw" }], "sys", false, undefined, {
    imageGeneration: true,
    onImageEvent: () => { throw new Error("progress unavailable"); }
  }), "Done.");
  assert.equal(images, 2);
  assert.equal(responses, 2);
  assert.equal(refreshes, 1);
});
