import { afterEach, describe, expect, it, vi } from "vitest";
import { requestJudgeChat, convertMessagesForProvider, convertMessagesForGemini, type JudgeMessage } from "../../supabase/functions/_shared/judge_transport";
import { readChatSse } from "../kenia/lib/chat-stream";

const messages: JudgeMessage[] = [
  { role: "user", content: "Quais são os meus direitos?" },
  { role: "assistant", content: "Apresente os fatos." },
  { role: "user", content: [
    { type: "text", text: "Veja as provas." },
    { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
    { type: "file", file: { filename: "prova.pdf", file_data: "data:application/pdf;base64,cGRm" } },
  ] },
];
const system = "Juiz Virtual: fundamentação no direito brasileiro. Especialização: trabalhista.";

describe("Juiz Virtual no mesmo caminho do Chat Multimodelo", () => {
  it.each(["claude-fcc", "big-pickle", "google/gemini-2.5-flash", "openai/gpt-5.5"])("encaminha o modelo %s sem substituí-lo", async (model) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
    await requestJudgeChat({ baseUrl: "https://example.invalid/", authorization: "Bearer test-session", apiKey: "test-public-key", model, system, messages }, fetcher);
    const call = fetcher.mock.calls[0];
    if (!call) throw new Error("A requisição não foi feita.");
    expect(call[0]).toBe("https://example.invalid/functions/v1/multi-model-chat");
    expect(JSON.parse(String(call[1]?.body)).model).toBe(model);
  });
  it("preserva o prompt jurídico, a área, o histórico e os anexos", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("ok"));
    await requestJudgeChat({ baseUrl: "https://example.invalid", authorization: "Bearer test-session", apiKey: "test-public-key", model: "claude-fcc", system, messages }, fetcher);
    const call = fetcher.mock.calls[0];
    if (!call) throw new Error("A requisição não foi feita.");
    expect(JSON.parse(String(call[1]?.body))).toEqual({ model: "claude-fcc", system, messages, cloudOnly: true });
    expect(call[1]?.headers).toEqual({ "Content-Type": "application/json", apikey: "test-public-key", Authorization: "Bearer test-session" });
    expect(call[1]?.signal).toBeInstanceOf(AbortSignal);
  });
  it("não disfarça erro do multimodelo como parecer jurídico", async () => {
    const upstream = new Response('{"error":"Limite atingido"}', { status: 429, headers: { "Content-Type": "application/json" } });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(upstream);
    const response = await requestJudgeChat({ baseUrl: "https://example.invalid", authorization: null, apiKey: "test-public-key", model: "claude-fcc", system, messages }, fetcher);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "Limite atingido" });
  });
  it("mantém anexos OpenAI sem convertê-los para [object Object]", () => {
    expect(convertMessagesForProvider(messages, "openai")).toEqual(messages);
  });
  it("envia imagem e PDF ao FCC no formato Anthropic", () => {
    expect(convertMessagesForProvider(messages, "anthropic")[2]?.content).toEqual([
      { type: "text", text: "Veja as provas." },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
      { type: "document", title: "prova.pdf", source: { type: "base64", media_type: "application/pdf", data: "cGRm" } },
    ]);
  });
  it("envia imagem e PDF ao Gemini como dados, não texto", () => {
    expect(convertMessagesForGemini(messages)[2]?.parts).toEqual([
      { text: "Veja as provas." },
      { inline_data: { mime_type: "image/png", data: "aW1hZ2U=" } },
      { inline_data: { mime_type: "application/pdf", data: "cGRm" } },
    ]);
    expect(convertMessagesForGemini(messages)[1]?.role).toBe("model");
  });
  it("lê UTF-8 fragmentado e a última linha sem quebra como no multimodelo", async () => {
    const encoded = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Olá, decisão fundamentada."}}]}');
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      for (const byte of encoded) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    } });
    const onDelta = vi.fn();
    expect(await readChatSse(new Response(body), onDelta)).toBe("Olá, decisão fundamentada.");
    expect(onDelta).toHaveBeenCalledWith("Olá, decisão fundamentada.");
  });
  it("rejeita resposta vazia em vez de deixar o juiz em branco", async () => {
    await expect(readChatSse(new Response("data: [DONE]\n\n"), () => {})).rejects.toThrow("vazia");
  });
  it("propaga erros estruturados em vez de ignorá-los", async () => {
    await expect(readChatSse(new Response('data: {"error":{"message":"Limite atingido"}}\n\n'), () => {})).rejects.toThrow("Limite atingido");
  });
});

// Exercita o handler real; apenas a consulta de prompts é substituída no ambiente de teste.
describe("Resposta completa do handler judge-ai", () => {
  afterEach(() => vi.unstubAllGlobals());
  async function loadHandler() {
    vi.resetModules();
    let handler: ((request: Request) => Promise<Response>) | undefined;
    vi.stubGlobal("Deno", {
      env: { get: (key: string) => key === "SUPABASE_URL" ? "https://example.invalid" : undefined },
      serve: (fn: (request: Request) => Promise<Response>) => { handler = fn; },
    });
    await import("../../supabase/functions/judge-ai/index");
    if (!handler) throw new Error("O handler não foi registrado.");
    return handler;
  }
  it("envia histórico ao multimodelo e devolve a resposta completa por SSE", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":"Parecer jurídico completo."}}]}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetcher);
    const handler = await loadHandler();
    const response = await handler(new Request("https://example.invalid/functions/v1/judge-ai", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-session", apikey: "test-public-key" }, body: JSON.stringify({ messages, model: "big-pickle", area: "" }) }));
    expect(response.status).toBe(200);
    expect(await readChatSse(response, () => {})).toBe("Parecer jurídico completo.");
    const call = fetcher.mock.calls[0];
    if (!call) throw new Error("A requisição não foi feita.");
    const body = JSON.parse(String(call[1]?.body));
    expect(body.model).toBe("big-pickle");
    expect(body.messages).toEqual(messages);
    expect(body.system).toContain("MISSÃO");
    expect(body.system).toContain("CONTEXTO TEMPORAL");
  });
  it("devolve JSON de sucesso sem convertê-lo em erro", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response('{"choices":[{"message":{"content":"Parecer em JSON."}}]}', { headers: { "Content-Type": "application/json" } })));
    const handler = await loadHandler();
    const response = await handler(new Request("https://example.invalid/functions/v1/judge-ai", { method: "POST", body: JSON.stringify({ case: "Fui demitido sem aviso prévio.", model: "claude-fcc" }) }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ choices: [{ message: { content: "Parecer em JSON." } }] });
  });
  it("devolve erro HTTP do provedor sem emitir uma sentença falsa", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response('{"error":"Modelo indisponível"}', { status: 503, headers: { "Content-Type": "application/json" } })));
    const handler = await loadHandler();
    const response = await handler(new Request("https://example.invalid/functions/v1/judge-ai", { method: "POST", body: JSON.stringify({ messages, model: "claude-fcc" }) }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Modelo indisponível" });
  });
});

import { requestJudgeReply } from "../kenia/lib/judge-response";
describe("Juiz com chave inativa no serviço publicado", () => {
  it("recupera o erro SSE antigo pelo multimodelo e preserva o protocolo jurídico", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"Erro: todos provedores falharam. Último erro: API key is inactive"}}]}\n\ndata: [DONE]\n\n'))
      .mockResolvedValueOnce(new Response('{"response":"Análise jurídica válida."}', { headers: { "Content-Type": "application/json" } }));
    const onReset = vi.fn();
    const reply = await requestJudgeReply({ baseUrl: "https://example.invalid", authorization: "Bearer session", apiKey: "public", model: "big-pickle", area: "", messages, onDelta: () => {}, onReset }, fetcher);
    expect(reply).toBe("Análise jurídica válida."); expect(onReset).toHaveBeenCalledOnce();
    const call = fetcher.mock.calls[1]; if (!call) throw Error("Fallback não chamado");
    expect(call[0]).toBe("https://example.invalid/functions/v1/multi-model-chat");
    const payload = JSON.parse(String(call[1]?.body)); expect(payload.cloudOnly).toBe(true); expect(payload.system).toContain("MISSÃO"); expect(payload.messages).toEqual(messages);
  });
  it("não converte falha de ambos os serviços em parecer", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{"error":"Sem provedor disponível"}', { status: 503 }));
    await expect(requestJudgeReply({ baseUrl: "https://example.invalid", authorization: "Bearer session", apiKey: "public", model: "big-pickle", area: "", messages, onDelta: () => {}, onReset: () => {} }, fetcher)).rejects.toThrow("503");
  });
});

describe("Juiz sem dependência de computador", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("o multimodelo não tenta FCC mesmo com proxy configurado quando cloudOnly está ativo", async () => {
    vi.resetModules();
    let handler: ((request: Request) => Promise<Response>) | undefined;
    vi.stubGlobal("Deno", { env: { get: (key: string) => key === "FCC_BASE_URL" ? "https://computer-proxy.example.invalid" : undefined }, serve: (fn: (request: Request) => Promise<Response>) => { handler = fn; } });
    const fetcher = vi.fn<typeof fetch>(); vi.stubGlobal("fetch", fetcher);
    await import("../../supabase/functions/multi-model-chat/index");
    if (!handler) throw Error("Handler não registrado");
    const response = await handler(new Request("https://example.invalid", { method: "POST", body: JSON.stringify({ messages, model: "claude-fcc", cloudOnly: true }) }));
    expect(response.status).toBe(503); expect(fetcher).not.toHaveBeenCalled();
  });
});
