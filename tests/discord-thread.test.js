import test from "node:test";
import assert from "node:assert/strict";
import { responsesModel, chatModel, responsesStream } from "./fixtures/providers.js";
import { animatedGif } from "./fixtures/images.js";

import { Client, MessageReferenceType } from "discord.js";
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
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};

  const runtime = await startDiscordBot(
    {
      name: "thread-test",
      botToken: "test-token",
      models: [responsesModel],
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

for (const model of [responsesModel, chatModel]) {
  const { api } = model.providerConfig;
  test(`${api} Discord replies preserve the tail across chunk boundaries and report incomplete streams`, { timeout: 2000 }, async (t) => {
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
    }, { models: [model] }, 60_000);
    const head = "\n\n\n" + "a".repeat(1997) + "끝";
    const complete = head + "나요";
    const delta = (text) => api === "responses"
      ? { type: "response.output_text.delta", delta: text }
      : { choices: [{ delta: { content: text } }] };
    const terminal = api === "responses"
      ? { type: "response.completed", response: { output: [
          { type: "message", content: [{ type: "output_text", text: head }] },
          { type: "message", content: [{ type: "output_text", text: "나" }, { type: "output_text", text: "요" }] }
        ] } }
      : { choices: [{ delta: {}, finish_reason: "stop" }] };

    for (const inThread of [true, false]) {
      const events = [delta(head), ...(api === "chat-completions" ? [delta("나요")] : []), terminal];
      wire = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
      const { message, sentMessages } = createDiscordMessage({ inThread });
      await listener(message);
      assert.equal(sentMessages.map(sent => sent.content).join(""), complete);
      assert.equal(sentMessages.length, 2);
    }

    if (api === "responses") {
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
  const listener = await startDiscordHarness(t, async () => responsesStream([{ type: "response.output_text.delta", delta: "answer" }]));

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
  const listener = await startDiscordHarness(t, async () => responsesStream([{ type: "response.output_text.delta", delta: "answer" }]));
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
      return responsesStream([{
        type: "response.output_item.done",
        item: {
          type: "function_call", name: "attach_file", call_id: "file-1",
          arguments: JSON.stringify({ filename: "result.txt", content: "done" })
        }
      }]);
    }
    return responsesStream([]);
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

test("answers mentionless replies to the bot but not forwards of its messages", async (t) => {
  const listener = await startDiscordHarness(t, async () => responsesStream([{ type: "response.output_text.delta", delta: "answer" }]));
  const botMessage = { id: "bot-answer", author: { id: "bot" }, content: "earlier", embeds: [], attachments: new Map() };

  for (const [type, answered] of [[MessageReferenceType.Default, true], [MessageReferenceType.Forward, false]]) {
    const { message, calls } = createDiscordMessage({ inThread: false });
    message.mentions = { has: () => false };
    message.reference = { messageId: botMessage.id, type };
    message.fetchReference = async () => botMessage;

    await listener(message);

    assert.equal(calls.reply.length, answered ? 1 : 0);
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
    return responsesStream([{ type: "response.output_text.delta", delta: "continued" }]);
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

test("ignores mentionless thread messages when the starter only forwards a bot message", async (t) => {
  const listener = await startDiscordHarness(t);
  const { message, calls } = createDiscordMessage();
  message.mentions.has = () => false;
  const botAnswer = { id: "answer", author: { id: "bot" } };
  message.channel.fetchStarterMessage = async () => ({
    id: "starter",
    author: { id: "user" },
    mentions: { has: () => false },
    reference: { messageId: botAnswer.id, type: MessageReferenceType.Forward },
    fetchReference: async () => botAnswer
  });

  await listener(message);

  assert.equal(calls.react, 0);
  assert.deepEqual(calls.send, []);
});

test("applies thread and channel reply policy to image progress, placeholder, and delivery", async (t) => {
  let imageFetches = 0;
  const listener = await startDiscordHarness(
    t,
    async (url, init) => {
      if (String(url).endsWith("/images/generations")) {
        imageFetches++;
        assert.equal(JSON.parse(init.body).model, "custom-image-model");
        return Response.json({ data: [{ b64_json: animatedGif.toString("base64") }] });
      }
      assert.equal(url, "https://provider.test/v1/responses");
      const body = JSON.parse(init.body);
      if (body.input.some((item) => item.type === "function_call_output")) {
        return responsesStream([]);
      }
      const item = {
        type: "function_call", id: `item-${imageFetches + 1}`, call_id: `image-${imageFetches + 1}`,
        name: "generate_image", arguments: JSON.stringify({ prompt: "generated image", gif: {} })
      };
      return responsesStream([
        { type: "response.output_item.added", item },
        { type: "response.output_item.done", item }
      ]);
    },
    { imageGeneration: true, imageGenerationModel: "custom-image-model" }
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

  assert.equal(imageFetches, 2);
});
