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
    if (!["codex", "anthropic"].includes(provider) || !name) {
      throw new Error("Each models entry requires a codex or anthropic provider and a model name");
    }
    return { provider, name };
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
