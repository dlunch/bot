export const responsesModel = {
  provider: "remote",
  name: "gpt-test",
  providerConfig: { api: "responses", baseUrl: "https://provider.test/v1", apiKey: "test-key" }
};

export const chatModel = {
  provider: "local",
  name: "local-test",
  providerConfig: { api: "chat-completions", baseUrl: "http://localhost:8000/v1" }
};

export function responsesStream(events) {
  const body = typeof events === "string" ? events : events.map(sseEvent).join("");
  return new Response(body + sseEvent({ type: "response.completed" }));
}

export function installFetchMock(handler) {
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

export function sseEvent(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}
