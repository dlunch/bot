// Unit tests for B5 (config schema + imageGeneration parsing).
// Uses Node's built-in test runner (node --test). No external deps.
//
// These tests write a temp services.json and invoke `loadServicesConfig`
// with the temp path directly, so we avoid monkey-patching fs/path/cwd.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadServicesConfig, parseMaxContextBytes } from "../src/index.js";
import { loadCliConfig } from "../src/cli.js";

test("context byte setting defaults to 200000 and accepts positive safe integers", () => {
  assert.equal(parseMaxContextBytes(undefined), 200000);
  assert.equal(parseMaxContextBytes("250000"), 250000);
});

test("context byte setting rejects invalid values instead of falling back", () => {
  for (const value of ["", "nope", "0", "-1", "1.5", String(Number.MAX_SAFE_INTEGER + 1)]) {
    assert.throws(() => parseMaxContextBytes(value), /positive safe integer/);
  }
});

const providers = { local: { api: "responses", baseUrl: "http://localhost:8000/v1" } };
const models = [{ provider: "local", name: "gpt-test" }];

async function writeTempServices(payload) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bot-config-test-"));
  const file = path.join(dir, "services.json");
  await fs.writeFile(file, JSON.stringify({ providers, models, ...payload }), "utf8");
  return {
    file,
    async cleanup() {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
}

test("reasoning effort is optional and normalized for every service and the CLI", async (t) => {
  const { file, cleanup } = await writeTempServices({});
  t.after(cleanup);
  for (const effort of [undefined, "none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    const entry = { reasoningEffort: effort === undefined ? undefined : ` ${effort} ` };
    const payload = { providers, models, cli: entry, slack: [entry], discord: [entry], irc: [entry] };
    await fs.writeFile(file, JSON.stringify(payload));
    const config = await loadServicesConfig(file);
    for (const section of [config.cli, config.slack[0], config.discord[0], config.irc[0]]) {
      assert.equal(section.reasoningEffort, effort);
    }
    assert.equal((await loadCliConfig(file)).reasoningEffort, effort);
  }
});

test("invalid reasoning effort fails config loading instead of using the model default", async (t) => {
  const { file, cleanup } = await writeTempServices({});
  t.after(cleanup);
  for (const value of [null, "", " ", "hgh", "HIGH", true, 1, {}, []]) {
    const entry = { reasoningEffort: value };
    for (const service of ["slack", "discord", "irc", "cli"]) {
      const payload = { providers, models, [service]: service === "cli" ? entry : [entry] };
      await fs.writeFile(file, JSON.stringify(payload));
      await assert.rejects(loadServicesConfig(file), /reasoningEffort must be one of:/);
    }
    await fs.writeFile(file, JSON.stringify({ providers, models, cli: entry }));
    await assert.rejects(loadCliConfig(file), /reasoningEffort must be one of:/);
  }
});

test("services and CLI inherit global AI settings and can override each field", async (t) => {
  const override = {
    models: [{ provider: "local", name: "custom-text" }],
    webSearch: false,
    imageGeneration: false,
    imageGenerationModel: " custom-image "
  };
  const payload = {
    models, webSearch: true, imageGeneration: true, imageGenerationModel: "global-image",
    slack: [{}, override], discord: [{}], irc: [{}], cli: override
  };
  const { file, cleanup } = await writeTempServices(payload);
  t.after(cleanup);
  const cfg = await loadServicesConfig(file);
  for (const config of [cfg.slack[0], cfg.discord[0], cfg.irc[0]]) {
    assert.deepEqual(config.models.map(({ name }) => name), ["gpt-test"]);
    assert.equal(config.webSearch, true);
    assert.equal(config.imageGeneration, true);
    assert.equal(config.imageGenerationModel, "global-image");
  }
  for (const config of [cfg.slack[1], cfg.cli, await loadCliConfig(file)]) {
    assert.deepEqual(config.models.map(({ name }) => name), ["custom-text"]);
    assert.equal(config.webSearch, false);
    assert.equal(config.imageGeneration, false);
    assert.equal(config.imageGenerationModel, "custom-image");
  }
});

test("services and CLI resolve named providers in inherited and overridden model lists", async (t) => {
  const router = { api: "chat-completions", baseUrl: "https://openrouter.ai/api/v1" };
  const local = { api: "responses", baseUrl: "http://localhost:8000/v1" };
  const first = { provider: "router", name: "openai/gpt-5" };
  const second = { provider: "local", name: "local-model" };
  const { file, cleanup } = await writeTempServices({
    providers: { router: { ...router, baseUrl: router.baseUrl + "/", apiKeyKey: "TEST_ROUTER" }, local },
    models: [first, second],
    discord: [{}],
    cli: { models: [second, first] }
  });
  t.after(cleanup);
  const previous = process.env.BOT_CREDENTIAL_TEST_ROUTER;
  t.after(() => {
    if (previous === undefined) delete process.env.BOT_CREDENTIAL_TEST_ROUTER;
    else process.env.BOT_CREDENTIAL_TEST_ROUTER = previous;
  });
  process.env.BOT_CREDENTIAL_TEST_ROUTER = "test-key";
  const config = await loadServicesConfig(file);
  const resolved = { ...first, providerConfig: { ...router, apiKey: "test-key" } };
  const resolvedLocal = { ...second, providerConfig: { ...local, apiKey: undefined } };
  assert.deepEqual(config.discord[0].models, [resolved, resolvedLocal]);
  assert.deepEqual((await loadCliConfig(file)).models, [resolvedLocal, resolved]);
  delete process.env.BOT_CREDENTIAL_TEST_ROUTER;
  await assert.rejects(loadCliConfig(file), /Missing service credential for apiKeyKey/);
});

test("invalid provider definitions and unknown model providers fail at load time", async (t) => {
  const { file, cleanup } = await writeTempServices({});
  t.after(cleanup);
  const local = { api: "responses", baseUrl: "http://localhost:8000/v1" };
  for (const [providers, message] of [
    [[], /providers must be an object/],
    [{ " local ": local }, /Invalid provider name/],
    [{ local: { ...local, api: "chat" } }, /providers.local.api must be/],
    [{ local: { ...local, baseUrl: "file:///v1" } }, /providers.local.baseUrl/],
    [{ local: { ...local, baseUrl: "https://example.org/v1?" } }, /providers.local.baseUrl/],
    [{ local: { ...local, apiKey: "secret" } }, /Use apiKeyKey/],
    [{}, /Unknown model provider "local"/]
  ]) {
    await fs.writeFile(file, JSON.stringify({ providers, models: [{ provider: "local", name: "test" }], cli: {} }));
    await assert.rejects(loadServicesConfig(file), message);
  }
});

test("missing IRC password references fail before connecting", async (t) => {
  const irc = { passwordKey: "TEST_IRC_PASSWORD", sasl: { passwordKey: "TEST_IRC_SASL" } };
  const { file, cleanup } = await writeTempServices({ irc: [irc] });
  t.after(cleanup);
  const credentials = {
    BOT_CREDENTIAL_TEST_IRC_PASSWORD: "server-pass",
    BOT_CREDENTIAL_TEST_IRC_SASL: "sasl-pass"
  };
  for (const [key, value] of Object.entries(credentials)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const config = await loadServicesConfig(file);
  assert.equal(config.irc[0].password, "server-pass");
  assert.equal(config.irc[0].sasl.password, "sasl-pass");
  delete process.env.BOT_CREDENTIAL_TEST_IRC_SASL;
  await assert.rejects(loadServicesConfig(file), /Missing service credential for passwordKey/);
});

test("(B) Slack bot config without imageGeneration field → defaults to false", async (t) => {
  const { file, cleanup } = await writeTempServices({
    slack: [
      {
        name: "main"
      }
    ]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.slack[0].imageGeneration, false);
  assert.equal(cfg.slack[0].imageGenerationModel, undefined);
});

test("(C) imageGeneration: \"true\" (string) → false (strict ===)", async (t) => {
  const { file, cleanup } = await writeTempServices({
    slack: [
      {
        name: "main",
        imageGeneration: "true"
      }
    ]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.slack[0].imageGeneration, false);
});

test("(C2) imageGeneration: 1 (integer) → false (strict ===)", async (t) => {
  const { file, cleanup } = await writeTempServices({
    slack: [
      {
        name: "main",
        imageGeneration: 1
      }
    ]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.slack[0].imageGeneration, false);
});

test("(C3) imageGeneration: \"false\" (string) → false", async (t) => {
  const { file, cleanup } = await writeTempServices({
    slack: [
      {
        name: "main",
        imageGeneration: "false"
      }
    ]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.slack[0].imageGeneration, false);
});

test("(D) IRC bot config with imageGeneration: true → parsed (inert, IRC connector ignores it)", async (t) => {
  // IRC normalizes the field for config-shape consistency but the IRC
  // connector never forwards it to `createAiResponse`. This test confirms
  // that the parser does NOT error out and leaves the field on the config
  // object (architecture.md §4: IRC 수정 없음, dead field).
  const { file, cleanup } = await writeTempServices({
    irc: [
      {
        name: "libera",
        server: "irc.libera.chat",
        port: 6697,
        ssl: true,
        nick: "chatbot",
        channels: ["#test"],
        imageGeneration: true
      }
    ]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.irc.length, 1);
  // Field is normalized for consistency; the IRC connector never reads it.
  assert.equal(cfg.irc[0].imageGeneration, true);
});

test("(D2) CLI config section parsed as a single object with strict imageGeneration", async (t) => {
  const { file, cleanup } = await writeTempServices({
    cli: {
      name: "dev",
      systemPrompt: "helpful cli",
      webSearch: true,
      imageGeneration: true
    }
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.ok(cfg.cli, "cli section should be present");
  assert.equal(cfg.cli.systemPrompt, "helpful cli");
  assert.equal(cfg.cli.webSearch, true);
  assert.equal(cfg.cli.imageGeneration, true);
});

test("(D3) CLI config section with imageGeneration: \"true\" → false (strict ===)", async (t) => {
  const { file, cleanup } = await writeTempServices({
    cli: { imageGeneration: "true" }
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.cli.imageGeneration, false);
});

test("(D4) CLI config section absent → cli is null", async (t) => {
  const { file, cleanup } = await writeTempServices({
    slack: [{ name: "s" }]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.cli, null);
});

test("(E) Discord bot config imageGeneration parsing (true / missing / bogus)", async (t) => {
  const { file, cleanup } = await writeTempServices({
    discord: [
      { name: "a", imageGeneration: true },
      { name: "b" },
      { name: "c", imageGeneration: "true" },
      { name: "d", imageGeneration: false }
    ]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.deepEqual(
    cfg.discord.map((b) => ({ name: b.name, img: b.imageGeneration })),
    [
      { name: "a", img: true },
      { name: "b", img: false },
      { name: "c", img: false },
      { name: "d", img: false }
    ]
  );
});
