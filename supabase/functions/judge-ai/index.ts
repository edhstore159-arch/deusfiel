import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import { getEvolvedPrompt } from "../_shared/prompts.ts";
import { chatCompletion, type ChatOptions } from "../_shared/llm.ts";
import { JUDGE_BASE_PROMPT, AREA_PROMPTS } from "../_shared/judge_prompt.ts";

type JudgeMessage = { role: string; content: unknown };
type JudgeProvider = "openai" | "google" | "anthropic" | "claude-fcc" | "zen";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const ROUTER_PROVIDER: Record<JudgeProvider, NonNullable<ChatOptions["preferProvider"]>> = {
  openai: "lovable",
  google: "gemini",
  anthropic: "emergent",
  "claude-fcc": "fcc",
  zen: "zen",
};

function estimateTokens(content: unknown): number {
  const text = typeof content === "string" ? content : JSON.stringify(content) ?? String(content);
  return Math.ceil(text.length / 3.5);
}

function truncateMessages(messages: JudgeMessage[], maxTokens: number): JudgeMessage[] {
  const systemMsgs = messages.filter((message) => message.role === "system");
  const otherMsgs = messages.filter((message) => message.role !== "system");
  let totalTokens = systemMsgs.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  const result = [...systemMsgs];

  for (let i = otherMsgs.length - 1; i >= 0; i--) {
    const message = otherMsgs[i];
    if (totalTokens + estimateTokens(message.content) > maxTokens && result.length > systemMsgs.length) {
      const omittedCount = i + 1;
      if (omittedCount > 0) {
        result.splice(systemMsgs.length, 0, {
          role: "system",
          content: `[AVISO: ${omittedCount} mensagens anteriores foram omitidas por limite de contexto. A conversa continua a partir da mensagem mais recente abaixo.]`,
        });
      }
      break;
    }
    result.splice(systemMsgs.length, 0, message);
    totalTokens += estimateTokens(message.content);
  }
  return result;
}

function inferProvider(model: string): JudgeProvider | null {
  if (model === "claude-fcc") return "claude-fcc";
  if (model === "big-pickle" || model === "deepseek-v4-flash-free") return "zen";
  if (model.startsWith("openai/")) return "openai";
  if (model.startsWith("google/")) return "google";
  if (/^(anthropic\/)?claude-/i.test(model)) return "anthropic";
  return null;
}

function normalizeModel(provider: JudgeProvider, model: string): string | undefined {
  if (provider === "claude-fcc" && model === "claude-fcc") return undefined;
  if (provider === "openai" && model.startsWith("openai/")) return model;
  if (provider === "google" && model.startsWith("google/")) return model.slice("google/".length);
  if (provider === "anthropic" && /^(anthropic\/)?claude-/i.test(model)) {
    return model.replace(/^anthropic\//i, "");
  }
  if (provider === "zen" && model) return model;
  return undefined;
}

function sseChunk(content: string): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
}

function sseDone(): Uint8Array {
  return new TextEncoder().encode("data: [DONE]\n\n");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const body = await req.json().catch(() => ({}));
    const rawMessages = Array.isArray(body.messages) ? body.messages as JudgeMessage[] : [];
    if (!rawMessages.length && typeof body.case !== "string") {
      return new Response(JSON.stringify({ error: "messages ou case obrigatório" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "claude-fcc";
    const rawProvider = typeof body.provider === "string" ? body.provider : inferProvider(model);
    if (!rawProvider || !Object.hasOwn(ROUTER_PROVIDER, rawProvider)) {
      return new Response(JSON.stringify({ error: `Provider inválido para o modelo selecionado: ${String(rawProvider)}` }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const provider = rawProvider as JudgeProvider;
    const routedModel = normalizeModel(provider, model);
    if (!routedModel && !(provider === "claude-fcc" && model === "claude-fcc")) {
      return new Response(JSON.stringify({ error: `Modelo ${model} não corresponde ao provider ${provider}` }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const area = typeof body.area === "string" ? body.area : "";
    let systemPrompt = JUDGE_BASE_PROMPT;
    if (area && AREA_PROMPTS[area]) systemPrompt += AREA_PROMPTS[area];

    if (area) {
      try {
        const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
        const { data: agent } = await supabase
          .from("ai_agents")
          .select("*")
          .ilike("area", area)
          .eq("active", true)
          .limit(1)
          .single();
        if (agent?.instructions) {
          systemPrompt += `\n\nINSTRUÇÕES ESPECÍFICAS DO AGENTE (${agent.name}):\n${agent.instructions}`;
        }
        if (agent?.goal) systemPrompt += `\n\nObjetivo do agente: ${agent.goal}`;
      } catch (error) {
        console.warn("[judge-ai] Falha ao buscar agente:", error);
      }
    }

    try {
      const evolved = await getEvolvedPrompt("judge", area || "*");
      if (evolved && evolved.trim().length > 100) systemPrompt = evolved;
    } catch (error) {
      console.warn("[judge-ai] Falha ao buscar prompt evoluído:", error);
    }

    const now = new Date();
    const fmtDate = new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "2-digit",
    }).format(now);
    const fmtTime = new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);
    systemPrompt += `\n\nCONTEXTO TEMPORAL: Hoje é ${fmtDate}, ${fmtTime}. Use essa referência quando necessário.`;

    const messages = rawMessages.length
      ? rawMessages
      : [{
          role: "user",
          content: `Abaixo está o enunciado do caso a ser julgado. Elabore a sentença original completa, resolvendo integralmente o caso, seguindo OBRIGATORIAMENTE as seções do fluxo (Relatório, Fundamentação, Análise das Provas, Enfrentamento das Questões Jurídicas, Fundamentação Constitucional e Dispositivo). O tópico de Direito Internacional deve ser incluído apenas se houver elemento de internacionalidade; o tópico de Inteligência Artificial deve ser incluído apenas se fizer parte do caso:\n\n${body.case}`,
        }];
    const finalMessages = truncateMessages(
      [{ role: "system", content: systemPrompt }, ...messages],
      100000,
    );

    const result = await chatCompletion({
      messages: finalMessages,
      model: routedModel,
      temperature: 0.3,
      maxTokens: 16000,
      timeoutMs: 300000,
      preferProvider: ROUTER_PROVIDER[provider],
      strictProvider: true,
      strictModel: true,
    });

    if (!result.ok) {
      const error = result.error || "Provider/model selecionado falhou";
      console.error(`[judge-ai] Falha no provider/model selecionado ${provider}/${model}:`, error);
      return new Response(JSON.stringify({ error, provider, model }), {
        status: result.status >= 400 ? result.status : 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const text = String(result.data?.choices?.[0]?.message?.content || "").trim();
    if (!text) {
      console.error(`[judge-ai] Resposta vazia do provider/model ${provider}/${model}`);
      return new Response(JSON.stringify({ error: "Provider/model selecionado retornou resposta vazia", provider, model }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`[judge-ai] Resposta do provider/model selecionado OK: ${provider} via ${result.provider}/${result.model}`);
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < text.length; i += 50) controller.enqueue(sseChunk(text.slice(i, i + 50)));
        controller.enqueue(sseDone());
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      },
    });
  } catch (error) {
    console.error("[judge-ai] Erro:", error);
    return new Response(JSON.stringify({ error: String(error instanceof Error ? error.message : error) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
