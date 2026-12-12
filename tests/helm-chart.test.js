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

test("Helm imports credentials from an existing Secret", { skip: !helmAvailable }, () => {
  const result = render("--set-string", "config.servicesExistingSecret=chat-credentials");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /kind: Secret/);
  assert.match(result.stdout, /prefix: BOT_CREDENTIAL_\s+secretRef:\s+name: chat-credentials/);
});

test("Helm runs one bot in a StatefulSet with a headless Service", { skip: !helmAvailable }, () => {
  const result = render();
  assert.equal(result.status, 0, result.stderr);
  const manifests = result.stdout.split(/^---$/m);
  const service = manifests.find((doc) => doc.includes("kind: Service\n"));
  const workload = manifests.find((doc) => doc.includes("kind: StatefulSet"));
  assert.match(service, /name: test-bot\n/);
  assert.match(service, /clusterIP: None/);
  assert.match(workload, /serviceName: test-bot\s+replicas: 1/);
  assert.doesNotMatch(result.stdout, /kind: Deployment|persistentVolumeClaim|volumeClaimTemplates|kind: PersistentVolumeClaim/);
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
    const result = render("--set-string", `config.services.${field}=private-token`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /replace inline tokens and passwords/);
    assert.doesNotMatch(result.stdout + result.stderr, /private-token/);
  }
});

test("Helm rejects multiple replicas", { skip: !helmAvailable }, () => {
  const result = render("--set", "replicaCount=2");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /replicaCount must be 1/);
});
