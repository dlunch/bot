const builtInProviders = ["codex", "anthropic"];

export function readCredential(entry, field) {
  const ref = `${field}Key`;
  if (Object.hasOwn(entry, field)) throw new Error(`Use ${ref} to reference a credential`);
  const key = entry[ref];
  if (key === undefined) return undefined;
  const value = typeof key === "string" && process.env[`BOT_CREDENTIAL_${key}`];
  if (!value) throw new Error(`Missing service credential for ${ref}`);
  return value;
}

export function parseServicesConfig(content) {
  const config = JSON.parse(content);
  const { providers = {} } = config;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    throw new Error("providers must be an object keyed by provider name");
  }

  const resolved = new Map();
  for (const [name, entry] of Object.entries(providers)) {
    if (!name.trim() || name !== name.trim() || builtInProviders.includes(name)) {
      throw new Error(`Invalid or reserved provider name "${name}"`);
    }
    if (!["responses", "chat-completions"].includes(entry?.api)) {
      throw new Error(`providers.${name}.api must be responses or chat-completions`);
    }
    const { api, baseUrl } = entry;
    const url = typeof baseUrl === "string" && URL.canParse(baseUrl) && new URL(baseUrl);
    if (!url || !/^https?:\/\//i.test(baseUrl) || url.username || url.password || /[?#]/.test(baseUrl)) {
      throw new Error(`providers.${name}.baseUrl must be an HTTP(S) URL without credentials, query or fragment`);
    }
    resolved.set(name, {
      api,
      baseUrl: url.href.replace(/\/+$/, ""),
      apiKey: readCredential(entry, "apiKey")
    });
  }
  return { ...config, providers: resolved };
}

function parseReasoningEffort(value) {
  if (value === undefined) return undefined;
  const effort = typeof value === "string" ? value.trim() : value;
  const allowed = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (!allowed.includes(effort)) {
    throw new Error(`reasoningEffort must be one of: ${allowed.join(", ")}`);
  }
  return effort;
}

export function resolveServiceSettings(config, service) {
  const entries = service.models ?? config.models;
  if (!Array.isArray(entries) || !entries.length) {
    throw new Error("models must contain at least one { provider, name } entry");
  }
  const models = entries.map((model) => {
    const provider = model?.provider;
    const name = typeof model?.name === "string" && model.name.trim();
    if (typeof provider !== "string" || !provider || !name) {
      throw new Error("Each models entry requires a provider and a model name");
    }
    if (builtInProviders.includes(provider)) return { provider, name };
    const providerConfig = config.providers.get(provider);
    if (!providerConfig) throw new Error(`Unknown model provider "${provider}"`);
    return { provider, name, providerConfig };
  });

  const imageModel = service.imageGenerationModel ?? config.imageGenerationModel;
  return {
    models,
    imageGenerationModel: typeof imageModel === "string" ? imageModel.trim() || undefined : undefined,
    webSearch: Boolean(service.webSearch ?? config.webSearch),
    imageGeneration: (service.imageGeneration ?? config.imageGeneration) === true,
    reasoningEffort: parseReasoningEffort(service.reasoningEffort),
    systemPrompt: typeof service.systemPrompt === "string" ? service.systemPrompt.trim() || undefined : undefined
  };
}
