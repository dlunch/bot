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

async function writeTempServices(payload) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bot-config-test-"));
  const file = path.join(dir, "services.json");
  await fs.writeFile(file, JSON.stringify(payload), "utf8");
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
    const entry = { model: "gpt-test", reasoningEffort: effort === undefined ? undefined : ` ${effort} ` };
    const payload = { cli: entry, slack: [entry], discord: [entry], irc: [entry] };
    await fs.writeFile(file, JSON.stringify(payload));
    const config = await loadServicesConfig(file);
    for (const section of [config.cli, config.slack[0], config.discord[0], config.irc[0]]) {
      assert.equal(section.reasoningEffort, effort);
    }
    const readFile = t.mock.method(fs, "readFile", async () => JSON.stringify(payload));
    try {
      assert.equal((await loadCliConfig()).reasoningEffort, effort);
    } finally {
      readFile.mock.restore();
    }
  }
});

test("invalid reasoning effort fails config loading instead of using the model default", async (t) => {
  const { file, cleanup } = await writeTempServices({});
  t.after(cleanup);
  for (const value of [null, "", " ", "hgh", "HIGH", true, 1, {}, []]) {
    const entry = { model: "gpt-test", reasoningEffort: value };
    for (const service of ["slack", "discord", "irc", "cli"]) {
      const payload = { [service]: service === "cli" ? entry : [entry] };
      await fs.writeFile(file, JSON.stringify(payload));
      await assert.rejects(loadServicesConfig(file), /reasoningEffort must be one of:/);
    }
    const readFile = t.mock.method(fs, "readFile", async () => JSON.stringify({ cli: entry }));
    try {
      await assert.rejects(loadCliConfig(), /reasoningEffort must be one of:/);
    } finally {
      readFile.mock.restore();
    }
  }
});

test("image generation settings are normalized for Slack, Discord, and CLI", async (t) => {
  const entry = {
    model: "gpt-test",
    imageGeneration: true,
    imageGenerationModel: " custom-image-model "
  };
  const payload = { slack: [entry], discord: [entry], cli: entry };
  const { file, cleanup } = await writeTempServices(payload);
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  t.mock.method(fs, "readFile", async () => JSON.stringify(payload));
  for (const config of [cfg.slack[0], cfg.discord[0], cfg.cli, await loadCliConfig()]) {
    assert.equal(config.imageGeneration, true);
    assert.equal(config.imageGenerationModel, "custom-image-model");
  }
});

test("(B) Slack bot config without imageGeneration field → defaults to false", async (t) => {
  const { file, cleanup } = await writeTempServices({
    slack: [
      {
        name: "main",
        botToken: "xoxb-x",
        appToken: "xapp-x",
        model: "gpt-5.3-codex"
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
        botToken: "xoxb-x",
        appToken: "xapp-x",
        model: "gpt-5.3-codex",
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
        botToken: "xoxb-x",
        appToken: "xapp-x",
        model: "gpt-5.3-codex",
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
        botToken: "xoxb-x",
        appToken: "xapp-x",
        model: "gpt-5.3-codex",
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
        nick: "codexbot",
        channels: ["#test"],
        model: "gpt-5.3-codex",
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
      model: "gpt-5",
      systemPrompt: "helpful cli",
      webSearch: true,
      imageGeneration: true
    }
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.ok(cfg.cli, "cli section should be present");
  assert.deepEqual(cfg.cli.models, ["gpt-5"]);
  assert.equal(cfg.cli.systemPrompt, "helpful cli");
  assert.equal(cfg.cli.webSearch, true);
  assert.equal(cfg.cli.imageGeneration, true);
});

test("(D3) CLI config section with imageGeneration: \"true\" → false (strict ===)", async (t) => {
  const { file, cleanup } = await writeTempServices({
    cli: { model: "gpt-5", imageGeneration: "true" }
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.cli.imageGeneration, false);
});

test("(D4) CLI config section absent → cli is null", async (t) => {
  const { file, cleanup } = await writeTempServices({
    slack: [{ name: "s", botToken: "t", appToken: "a", model: "gpt-5" }]
  });
  t.after(cleanup);

  const cfg = await loadServicesConfig(file);
  assert.equal(cfg.cli, null);
});

test("(E) Discord bot config imageGeneration parsing (true / missing / bogus)", async (t) => {
  const { file, cleanup } = await writeTempServices({
    discord: [
      { name: "a", botToken: "t1", model: "gpt-5", imageGeneration: true },
      { name: "b", botToken: "t2", model: "gpt-5" },
      { name: "c", botToken: "t3", model: "gpt-5", imageGeneration: "true" },
      { name: "d", botToken: "t4", model: "gpt-5", imageGeneration: false }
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
