import test from "node:test";
import assert from "node:assert/strict";
import { animatedGif } from "./fixtures/images.js";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

import { Client } from "discord.js";
import { __testing__ as codexAuthTesting } from "../src/codex-auth.js";
import { startDiscordBot } from "../src/connectors/discord.js";

async function startDiscordHarness(
  t,
  fetchImpl = async () => {
    throw new Error("AI fetch should not run");
  },
  configOverrides = {},
  streamUpdateMs = 0
) {
  const originalLogin = Client.prototype.login;
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.ANTHROPIC_API_KEY;
  const originalAuthFile = process.env.CODEX_AUTH_FILE;
  const originalAccessToken = process.env.CODEX_ACCESS_TOKEN;
  const originalRefreshToken = process.env.CODEX_REFRESH_TOKEN;
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  let client;

  Client.prototype.login = async function login() {
    client = this;
    this.user = { id: "bot" };
    return "test-token";
  };
  globalThis.fetch = fetchImpl;
  process.env.ANTHROPIC_API_KEY = "test-key";
  const authFile = `/tmp/bot-discord-thread-${randomUUID()}.json`;
  process.env.CODEX_AUTH_FILE = authFile;
  process.env.CODEX_ACCESS_TOKEN = [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url"),
    "test-signature"
  ].join(".");
  process.env.CODEX_REFRESH_TOKEN = "test-refresh-token";
  codexAuthTesting.reset();
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};

  const runtime = await startDiscordBot(
    {
      name: "thread-test",
      botToken: "test-token",
      models: ["test-model"],
      providers: { anthropic: { models: ["test-model"] } },
      webSearch: false,
      systemPrompt: "test",
      imageGeneration: false,
      ...configOverrides
    },
    { maxContextBytes: 200_000, discordStreamUpdateMs: streamUpdateMs }
  );

  t.after(async () => {
    await runtime.stop();
    Client.prototype.login = originalLogin;
    globalThis.fetch = originalFetch;
    codexAuthTesting.reset();
    if (originalApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalApiKey;
    }
    if (originalAuthFile === undefined) {
      delete process.env.CODEX_AUTH_FILE;
    } else {
      process.env.CODEX_AUTH_FILE = originalAuthFile;
    }
    if (originalAccessToken === undefined) {
      delete process.env.CODEX_ACCESS_TOKEN;
    } else {
      process.env.CODEX_ACCESS_TOKEN = originalAccessToken;
    }
    if (originalRefreshToken === undefined) {
      delete process.env.CODEX_REFRESH_TOKEN;
    } else {
      process.env.CODEX_REFRESH_TOKEN = originalRefreshToken;
    }
    rmSync(authFile, { force: true });
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  });

  return client.listeners("messageCreate")[0];
}

function createDiscordMessage({ content = "hello", inThread = true, system = false } = {}) {
  const calls = {
    react: 0,
    reply: [],
    send: [],
    history: 0,
    starter: 0,
    reference: 0
  };
  const sentMessages = [];
  const channel = {
    type: inThread ? 11 : 0,
    isThread: () => inThread,
    messages: {
      async fetch() {
        calls.history += 1;
        return new Map();
      }
    },
    async fetchStarterMessage() {
      calls.starter += 1;
      return null;
    },
    async send(payload) {
      calls.send.push(payload);
      const sent = {
        id: `sent-${calls.send.length}`,
        content: payload.content,
        async edit(content) { this.content = content; },
        async delete() {}
      };
      sentMessages.push(sent);
      return sent;
    }
  };
  const message = {
    id: "source",
    channelId: inThread ? "thread" : "channel",
    createdTimestamp: 200,
    system,
    content,
    author: { id: "user", bot: false },
    mentions: { has: () => true },
    reference: null,
    embeds: [],
    attachments: new Map(),
    channel,
    async react() {
      calls.react += 1;
      return { users: { remove: async () => {} } };
    },
    async reply(payload) {
      calls.reply.push(payload);
      const sent = {
        id: `reply-${calls.reply.length}`,
        content: payload.content,
        async edit(content) { this.content = content; },
        async delete() {}
      };
      sentMessages.push(sent);
      return sent;
    },
    async fetchReference() {
      calls.reference += 1;
      throw new Error("no reference");
    }
  };
  return { message, calls, sentMessages };
}

function anthropicTextResponse(text) {
  return {
    ok: true,
    status: 200,
    body: null,
    text: async () => JSON.stringify({ content: [{ type: "text", text }] })
  };
}

function anthropicStreamResponse(events, terminalType = "message_stop") {
  const body = [...events, { type: terminalType }]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      }
    }),
    text: async () => body
  };
}

for (const provider of ["codex", "anthropic"]) {
  test(`${provider} Discord replies preserve the tail across chunk boundaries and report incomplete streams`, { timeout: 2000 }, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let wire;
    let networkFailure = false;
    let source;
    let requests = 0;
    const listener = await startDiscordHarness(t, async () => {
      requests++;
      if (networkFailure) {
        return new Response(new ReadableStream({
          start(controller) {
            source = controller;
            controller.enqueue(new TextEncoder().encode(wire));
          }
        }));
      }
      return new Response(wire);
    }, { providers: { [provider]: { models: ["test-model"] } } }, 60_000);
    const head = "\n\n\n" + "a".repeat(1997) + "끝";
    const complete = head + "나요";
    const delta = (text) => provider === "codex"
      ? { type: "response.output_text.delta", delta: text }
      : { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
    const terminal = provider === "codex"
      ? { type: "response.completed", response: { output: [
          { type: "message", content: [{ type: "output_text", text: head }] },
          { type: "message", content: [{ type: "output_text", text: "나" }, { type: "output_text", text: "요" }] }
        ] } }
      : { type: "message_stop" };

    for (const inThread of [true, false]) {
      // Codex's complete snapshot repairs a missing final delta; Anthropic's
      // final delta waits for the connector's deferred update.
      const events = [delta(head), ...(provider === "anthropic" ? [delta("나요")] : []), terminal];
      wire = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
      const { message, sentMessages } = createDiscordMessage({ inThread });
      await listener(message);
      assert.equal(sentMessages.map(sent => sent.content).join(""), complete);
      assert.equal(sentMessages.length, 2);
    }

    if (provider === "codex") {
      const item = { type: "message", content: [{ type: "output_text", text: complete }] };
      const sparseCompletions = [
        // Metadata-only completion must not erase already streamed text.
        [delta(complete), { type: "response.completed", response: { status: "completed", output: [] } }],
        // A partial completion snapshot must not override complete item events.
        [delta(head), { type: "response.output_item.done", item }, {
          type: "response.completed", response: { output_text: "끝나요" }
        }]
      ];
      for (const events of sparseCompletions) {
        wire = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
        const { message, sentMessages } = createDiscordMessage();
        await listener(message);
        assert.equal(sentMessages.map(sent => sent.content).join(""), complete);
      }
    }

    const requestsBeforeError = requests;
    wire = `data: ${JSON.stringify(delta("답변이 완료되었"))}\n\ndata: {"type":`;
    const { message, sentMessages } = createDiscordMessage();
    await listener(message);
    t.mock.timers.tick(60_000);
    assert.equal(requests, requestsBeforeError + 1, "a partial response must not be retried");
    assert.match(sentMessages[0].content, /^답변이 완료되었\n\n⚠️ 출력 중 에러가 발생했습니다\.$/);

    networkFailure = true;
    wire = `data: ${JSON.stringify(delta("답변이 완료되었"))}\n\n`;
    const interrupted = createDiscordMessage();
    const send = interrupted.message.channel.send;
    interrupted.message.channel.send = async (payload) => {
      const reply = await send(payload);
      source.error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
      return reply;
    };
    await listener(interrupted.message);
    assert.equal(requests, requestsBeforeError + 2, "even retryable network errors must not restart posted text");
    assert.match(interrupted.sentMessages[0].content, /⚠️ 출력 중 에러가 발생했습니다\.$/);
  });
}

test("ignores Discord system message events before any response work", async (t) => {
  let aiFetches = 0;
  const listener = await startDiscordHarness(t, async () => {
    aiFetches += 1;
    throw new Error("unexpected AI fetch");
  });
  const { message, calls } = createDiscordMessage({ system: true });

  await listener(message);

  assert.equal(calls.react, 0);
  assert.equal(calls.history, 0);
  assert.equal(calls.starter, 0);
  assert.equal(calls.reference, 0);
  assert.deepEqual(calls.reply, []);
  assert.deepEqual(calls.send, []);
  assert.equal(aiFetches, 0);
});

test("sends no-context and generated text directly in threads without reply payloads", async (t) => {
  const listener = await startDiscordHarness(t, async () => anthropicTextResponse("answer"));

  const empty = createDiscordMessage({ content: "" });
  await listener(empty.message);
  assert.deepEqual(empty.calls.reply, []);
  assert.equal(empty.calls.send.length, 1);
  assert.equal(empty.calls.send[0].content, "질문을 같이 보내주세요.");
  assert.equal(Object.hasOwn(empty.calls.send[0], "reply"), false);

  const text = createDiscordMessage();
  await listener(text.message);
  assert.deepEqual(text.calls.reply, []);
  assert.equal(text.calls.send.length, 1);
  assert.equal(text.calls.send[0].content, "answer");
  assert.equal(Object.hasOwn(text.calls.send[0], "reply"), false);
});

test("keeps the first generated message as a reply outside threads", async (t) => {
  const listener = await startDiscordHarness(t, async () => anthropicTextResponse("answer"));
  const { message, calls } = createDiscordMessage({ inThread: false });

  await listener(message);

  assert.equal(calls.reply.length, 1);
  assert.equal(calls.reply[0].content, "answer");
  assert.deepEqual(calls.send, []);
});

test("sends top-level errors directly in threads without a reply payload", async (t) => {
  const listener = await startDiscordHarness(t, async () => {
    throw new Error("provider failed");
  });
  const { message, calls } = createDiscordMessage();

  await listener(message);

  assert.deepEqual(calls.reply, []);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].content, "에러가 발생했습니다. 잠시 후 다시 시도해주세요.");
  assert.equal(Object.hasOwn(calls.send[0], "reply"), false);
});

test("asks for a supported image again when a Discord image-only thread request cannot load", async (t) => {
  const fetchUrls = [];
  const listener = await startDiscordHarness(t, async (url) => {
    fetchUrls.push(String(url));
    throw new Error("neither attachment nor provider should be fetched");
  });
  const { message, calls } = createDiscordMessage({ content: "" });
  message.attachments = new Map([["unsupported", {
    id: "unsupported",
    name: "image.avif",
    contentType: "image/avif",
    url: "https://files.test/unsupported"
  }]]);

  await listener(message);

  assert.deepEqual(fetchUrls, []);
  assert.deepEqual(calls.reply, []);
  assert.equal(calls.send.length, 1);
  assert.equal(
    calls.send[0].content,
    "현재 요청의 이미지를 불러올 수 없어요. JPEG, PNG, GIF 또는 WebP 이미지를 다시 첨부해 주세요."
  );
  assert.equal(Object.hasOwn(calls.send[0], "reply"), false);
});

test("omits reply payloads from thread file progress, placeholder, and delivery", async (t) => {
  let round = 0;
  const listener = await startDiscordHarness(t, async () => {
    round += 1;
    if (round === 1) {
      return anthropicStreamResponse([
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "file-1", name: "attach_file" }
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify({ filename: "result.txt", content: "done" })
          }
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" } }
      ]);
    }
    return anthropicStreamResponse([
      { type: "message_delta", delta: { stop_reason: "end_turn" } }
    ]);
  });
  const { message, calls } = createDiscordMessage();

  await listener(message);

  assert.equal(round, 2);
  assert.deepEqual(calls.reply, []);
  assert.equal(calls.send.length, 3);
  assert.equal(calls.send[0].content, "📎 파일 생성 중...");
  assert.equal(calls.send[1].content, "파일을 첨부했습니다.");
  assert.equal(calls.send[2].files[0].name, "result.txt");
  for (const payload of calls.send) {
    assert.equal(Object.hasOwn(payload, "reply"), false);
  }
});

test("continues mentionless threads when the starter ancestry contains the bot", async (t) => {
  let parentForwardFetches = 0;
  let contextStarted = false;
  let parentForwardFetchesAtAi;
  const listener = await startDiscordHarness(t, async () => {
    parentForwardFetchesAtAi = parentForwardFetches;
    assert.equal(contextStarted, true);
    assert.equal(parentForwardFetchesAtAi, 1);
    return anthropicTextResponse("continued");
  });
  const { message, calls } = createDiscordMessage();
  message.mentions.has = () => false;
  message.channel.messages.fetch = async (params) => {
    if (Object.hasOwn(params, "before")) {
      contextStarted = true;
      assert.equal(parentForwardFetches, 0);
    } else {
      assert.deepEqual(params, { limit: 100 });
      assert.equal(contextStarted, false);
      assert.equal(parentForwardFetches, 0);
    }
    calls.history += 1;
    return new Map();
  };

  const parentChannel = {
    messages: {
      async fetch(params) {
        assert.equal(contextStarted, true);
        parentForwardFetches += 1;
        assert.deepEqual(params, { after: "answer", limit: 100 });
        return new Map([[starterSource.id, starterSource]]);
      }
    }
  };
  const original = {
    id: "original",
    channelId: "parent",
    createdTimestamp: 100,
    content: "original",
    author: { id: "user" },
    embeds: [],
    attachments: new Map(),
    channel: parentChannel
  };
  const answer = {
    id: "answer",
    channelId: "parent",
    createdTimestamp: 110,
    content: "answer",
    author: { id: "bot" },
    reference: { messageId: original.id },
    embeds: [],
    attachments: new Map(),
    channel: parentChannel,
    fetchReference: async () => original
  };
  const starterSource = {
    id: "starter",
    channelId: "parent",
    createdTimestamp: 130,
    content: "open thread",
    author: { id: "user" },
    reference: { messageId: answer.id },
    embeds: [],
    attachments: new Map(),
    channel: parentChannel,
    fetchReference: async () => answer
  };
  const systemProxy = {
    id: "starter",
    channelId: "thread",
    createdTimestamp: 130,
    system: true,
    author: { id: "user" },
    reference: { messageId: starterSource.id, channelId: "parent" },
    fetchReference: async () => starterSource
  };
  message.channel.fetchStarterMessage = async () => {
    calls.starter += 1;
    return systemProxy;
  };

  await listener(message);

  assert.equal(calls.starter, 2);
  assert.equal(calls.history, 2);
  assert.equal(parentForwardFetchesAtAi, 1);
  assert.equal(parentForwardFetches, 1);
  assert.deepEqual(calls.reply, []);
  assert.equal(calls.send.at(-1).content, "continued");
  assert.equal(Object.hasOwn(calls.send.at(-1), "reply"), false);
});

test("applies thread and channel reply policy to image progress, placeholder, and delivery", async (t) => {
  let authFetches = 0;
  let imageFetches = 0;
  const listener = await startDiscordHarness(
    t,
    async (url, init) => {
      if (String(url).includes("auth.openai.com")) {
        authFetches += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            access_token: "test-access-token",
            refresh_token: "test-refresh-token",
            expires_in: 3600
          })
        };
      }
      if (String(url).endsWith("/images/generations")) {
        imageFetches++;
        assert.equal(JSON.parse(init.body).model, "custom-image-model");
        return Response.json({ data: [{ b64_json: animatedGif.toString("base64") }] });
      }
      assert.match(String(url), /codex\/responses/);
      const body = JSON.parse(init.body);
      if (body.input.some((item) => item.type === "function_call_output")) {
        return anthropicStreamResponse([], "response.completed");
      }
      const item = {
        type: "function_call", id: `item-${imageFetches + 1}`, call_id: `image-${imageFetches + 1}`,
        name: "generate_image", arguments: JSON.stringify({ prompt: "generated image", gif: {} })
      };
      return anthropicStreamResponse([
        { type: "response.output_item.added", item },
        { type: "response.output_item.done", item }
      ], "response.completed");
    },
    { models: ["image-model"], providers: {}, imageGeneration: true, imageGenerationModel: "custom-image-model" }
  );

  const thread = createDiscordMessage();
  await listener(thread.message);
  assert.deepEqual(thread.calls.reply, []);
  assert.equal(thread.calls.send.length, 3);
  assert.equal(thread.calls.send[0].content, "🎨 이미지 생성 중...");
  assert.equal(thread.calls.send[1].content, "이미지를 생성했습니다.");
  assert.equal(thread.calls.send[2].files[0].name, "image-image-1.gif");
  assert.equal(thread.calls.send[2].files[0].attachment.equals(animatedGif), true);
  for (const payload of thread.calls.send) {
    assert.equal(Object.hasOwn(payload, "reply"), false);
  }

  const channel = createDiscordMessage({ inThread: false });
  await listener(channel.message);
  assert.deepEqual(channel.calls.reply, []);
  assert.equal(channel.calls.send.length, 3);
  for (const payload of channel.calls.send) {
    assert.deepEqual(payload.reply, {
      messageReference: "source",
      failIfNotExists: false
    });
  }

  assert.equal(authFetches, 0);
  assert.equal(imageFetches, 2);
});
