import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const chart = new URL("../helm/bot", import.meta.url).pathname;
const helmAvailable = spawnSync("helm", ["version", "--short"], {
  encoding: "utf8"
}).status === 0;

function render(...args) {
  return spawnSync("helm", ["template", "test", chart, ...args], {
    encoding: "utf8"
  });
}

const configuredCodex = [
  "--set-string",
  "auth.codex.accessToken=access-seed",
  "--set-string",
  "auth.codex.refreshToken=refresh-seed"
];

test("Helm rejects default values without any authentication source", {
  skip: !helmAvailable
}, () => {
  const result = render();

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Codex access\/refresh tokens or auth\.anthropic\.apiKey are required/i);
});

test("Helm wires Codex bootstrap tokens and the persistent auth bundle", {
  skip: !helmAvailable
}, () => {
  const result = render(...configuredCodex);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CODEX_ACCESS_TOKEN: "access-seed"/);
  assert.match(result.stdout, /CODEX_REFRESH_TOKEN: "refresh-seed"/);
  assert.match(result.stdout, /- name: CODEX_ACCESS_TOKEN\s+valueFrom:\s+secretKeyRef:[\s\S]*?key: CODEX_ACCESS_TOKEN\s+optional: true/);
  assert.match(result.stdout, /- name: CODEX_REFRESH_TOKEN\s+valueFrom:\s+secretKeyRef:[\s\S]*?key: CODEX_REFRESH_TOKEN\s+optional: true/);
  assert.match(result.stdout, /- name: CODEX_AUTH_FILE\s+value: "\/app\/data\/codex-auth\.json"/);
  assert.match(result.stdout, /replicas: 1/);
  assert.match(result.stdout, /strategy:\s+type: Recreate/);
  assert.match(result.stdout, /mountPath: "\/app\/data"/);
});

test("Helm derives the auth bundle path from a normalized custom PVC mount", {
  skip: !helmAvailable
}, () => {
  const result = render(
    ...configuredCodex,
    "--set-string",
    "auth.persistence.mountPath=/custom//data/"
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /- name: CODEX_AUTH_FILE\s+value: "\/custom\/data\/codex-auth\.json"/);
  assert.match(result.stdout, /- name: auth-state\s+mountPath: "\/custom\/data"/);
});

for (const [name, mountPath] of [
  ["an empty mount path", ""],
  ["a relative mount path", "custom/data"]
]) {
  test(`Helm rejects ${name}`, { skip: !helmAvailable }, () => {
    const result = render(
      ...configuredCodex,
      "--set-string",
      `auth.persistence.mountPath=${mountPath}`
    );

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /auth\.persistence\.mountPath must be a non-empty absolute path/);
  });
}

test("Helm accepts an Anthropic-only self-managed Secret", {
  skip: !helmAvailable
}, () => {
  const result = render(
    "--set-string",
    "auth.anthropic.apiKey=anthropic-seed"
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ANTHROPIC_API_KEY: "anthropic-seed"/);
  assert.doesNotMatch(result.stdout, /CODEX_ACCESS_TOKEN: "/);
  assert.doesNotMatch(result.stdout, /CODEX_REFRESH_TOKEN: "/);
});

for (const [name, args] of [
  ["access token", ["--set-string", "auth.codex.accessToken=access-seed"]],
  ["refresh token", ["--set-string", "auth.codex.refreshToken=refresh-seed"]]
]) {
  test(`Helm rejects a self-managed Secret with only a Codex ${name}`, {
    skip: !helmAvailable
  }, () => {
    const result = render(...args);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /auth\.codex\.accessToken and auth\.codex\.refreshToken must be set together/);
  });
}

test("Helm references optional Codex keys from an existing Secret", {
  skip: !helmAvailable
}, () => {
  const result = render(
    "--set-string",
    "auth.existingSecret=shared-auth",
    "--set-string",
    "config.servicesExistingSecret=chat-credentials"
  );

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Source: bot\/templates\/auth-secret\.yaml/);
  assert.doesNotMatch(result.stdout, /Source: bot\/templates\/services-secret\.yaml/);
  assert.match(result.stdout, /prefix: BOT_CREDENTIAL_\s+secretRef:\s+name: chat-credentials/);
  assert.match(result.stdout, /- name: CODEX_ACCESS_TOKEN\s+valueFrom:\s+secretKeyRef:\s+name: shared-auth\s+key: CODEX_ACCESS_TOKEN\s+optional: true/);
  assert.match(result.stdout, /- name: CODEX_REFRESH_TOKEN\s+valueFrom:\s+secretKeyRef:\s+name: shared-auth\s+key: CODEX_REFRESH_TOKEN\s+optional: true/);
});

test("Helm mounts public AI settings and imports service credentials from a Secret", {
  skip: !helmAvailable
}, () => {
  const providers = {
    router: { api: "chat-completions", baseUrl: "https://openrouter.ai/api/v1", apiKeyKey: "ROUTER_KEY" }
  };
  const models = [{ provider: "router", name: "text-model" }];
  const discord = [{ botTokenKey: "DISCORD_TOKEN", imageGeneration: false }];
  const result = render(
    "--set-json", `config.providers=${JSON.stringify(providers)}`,
    "--set-json", `config.models=${JSON.stringify(models)}`,
    "--set", "config.webSearch=true,config.imageGeneration=true",
    "--set-string", "config.imageGenerationModel=image-model",
    "--set-json", `config.services.discord=${JSON.stringify(discord)}`,
    "--set", "config.services.cli.webSearch=false",
    "--set-string", "config.serviceCredentials.DISCORD_TOKEN=private-token,config.serviceCredentials.ROUTER_KEY=private-key"
  );
  assert.equal(result.status, 0, result.stderr);
  const manifests = result.stdout.split(/^---$/m);
  const configMap = manifests.find((doc) => doc.includes("kind: ConfigMap"));
  const secret = manifests.find((doc) => doc.includes("templates/services-secret.yaml"));
  const config = JSON.parse(configMap.match(/services\.json: \|\s+(.+)/)[1]);
  assert.deepEqual(config.providers, providers);
  assert.deepEqual(config.models, models);
  assert.equal(config.webSearch, true);
  assert.equal(config.imageGeneration, true);
  assert.equal(config.imageGenerationModel, "image-model");
  assert.deepEqual(config.discord, discord);
  assert.deepEqual(config.cli, { webSearch: false });
  assert.doesNotMatch(configMap, /private-token|private-key/);
  assert.match(secret, /DISCORD_TOKEN: private-token/);
  assert.match(secret, /ROUTER_KEY: private-key/);
  assert.doesNotMatch(secret, /text-model|image-model|services\.json/);
  assert.match(result.stdout, /prefix: BOT_CREDENTIAL_\s+secretRef:\s+name: test-bot-services/);
  assert.match(result.stdout, /name: services-config\s+configMap:\s+name: test-bot-services/);
});

test("Helm accepts a local provider without any Secret", { skip: !helmAvailable }, () => {
  const result = render(
    "--set", "config.providers.local.api=responses,config.providers.local.baseUrl=http://local:8000/v1",
    "--set", "config.models[0].provider=local,config.models[0].name=test"
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /kind: Secret/);
});

test("Helm rejects inline provider credentials before rendering a ConfigMap", { skip: !helmAvailable }, () => {
  for (const value of ["apiKey=private-key", "baseUrl=https://user:private-key@example.org/v1"]) {
    const result = render("--set-string", `config.providers.router.${value}`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /apiKeyKey/);
    assert.doesNotMatch(result.stdout + result.stderr, /private-key/);
  }
});

test("Helm rejects inline service credentials before rendering a ConfigMap", {
  skip: !helmAvailable
}, () => {
  for (const field of ["slack[0].botToken", "slack[0].appToken", "discord[0].botToken", "irc[0].password", "irc[0].sasl.password"]) {
    const result = render(...configuredCodex, "--set-string", `config.services.${field}=private-token`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /replace inline tokens and passwords/);
    assert.doesNotMatch(result.stdout + result.stderr, /private-token/);
  }
});

for (const [name, args, message] of [
  ["multiple replicas", ["--set", "replicaCount=2"], "replicaCount must be 1"],
  ["a rolling strategy", ["--set-string", "strategy.type=RollingUpdate"], "strategy.type must be Recreate"]
]) {
  test(`Helm rejects ${name}`, { skip: !helmAvailable }, () => {
    const result = render(...configuredCodex, ...args);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(message.replaceAll(".", "\\.")));
  });
}
