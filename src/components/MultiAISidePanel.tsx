import { useState, useRef, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";

// ==================== CONFIGURA\u00C7\u00D5ES OTIMIZADAS ====================

const OLLAMA_URL = (
  import.meta.env.VITE_OLLAMA_URL ||
  "https://october-detached-tipped.ngrok-free.dev/api/generate"
).replace(/\/$/, "");

const OLLAMA_MODEL = "qwen2.5:3b-instruct";

const FCC_URL = (
  import.meta.env.VITE_FCC_URL || "https://fcc-server.onrender.com"
).replace(/\/$/, "");
const FCC_AUTH_TOKEN = import.meta.env.VITE_FCC_AUTH_TOKEN || import.meta.env.VITE_NEMOTRON_API_KEY || "freecc";
const FCC_MODEL = import.meta.env.VITE_FCC_MODEL || "opencode/nemotron-3-ultra-free";

// Timeouts progressivos: provedores r\u00E1pidos primeiro
const TIMEOUTS = {
  groq: 15000,      // Groq \u00E9 muito r\u00E1pido (~2-5s)
  gemini: 15000,    // Gemini Flash \u00E9 r\u00E1pido
  openrouter: 20000, // OpenRouter varia
  ollama: 25000,    // Ollama local pode ser mais lento
  "claude-fcc": 30000, // FCC pode ter lat\u00EAncia de rede
};

// Max tokens reduzidos para respostas mais r\u00E1pidas
const MAX_TOKENS = {
  groq: 300,
  gemini: 300,
  openrouter: 300,
  ollama: 250,
  "claude-fcc": 300,
};

// ==================== PROVEDORES COM STREAMING ====================

async function* streamOllama(msg: string, history: { role: string; content: string }[]): AsyncGenerator<string> {
  const systemPrompt = "Voce e um assistente juridico inteligente. Responda de forma clara, objetiva e profissional em portugues do Brasil.";
  const conversation = history
    .map((m) => `${m.role === "user" ? "Cliente" : "Assistente"}: ${m.content}`)
    .join("\n");
  const prompt = `${systemPrompt}\n\n${conversation}\nCliente: ${msg}\nAssistente:`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUTS.ollama);

  try {
    const res = await fetch(OLLAMA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true" },
      signal: controller.signal,
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        system: systemPrompt,
        prompt,
        stream: true,  // HABILITADO STREAMING
        think: false,
        keep_alive: "10m",
        options: { num_ctx: 2048, num_predict: MAX_TOKENS.ollama, temperature: 0.3 },
      }),
    });

    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.trim()) {
            try {
              const data = JSON.parse(line);
              if (data.response) yield data.response;
            } catch {}
          }
        }
      }
      // Processar buffer final
      if (buffer.trim()) {
        try {
          const data = JSON.parse(buffer);
          if (data.response) yield data.response;
        } catch {}
      }
    }
  } catch (e: any) {
    if (e.name !== "AbortError") throw e;
    throw new Error("Timeout Ollama");
  } finally {
    clearTimeout(timeout);
  }
}

async function* streamGemini(msg: string): AsyncGenerator<string> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?key=`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: msg }] }],
          generationConfig: { maxOutputTokens: MAX_TOKENS.gemini, temperature: 0.4 },
        }),
      }
    );

    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.trim().startsWith("data: ")) {
            try {
              const data = JSON.parse(line.slice(6));
              const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
              if (text) yield text;
            } catch {}
          }
        }
      }
    }
  } catch (e: any) {
    throw new Error(e?.message || "Erro Gemini");
  }
}

async function* streamGroq(msg: string, history: { role: string; content: string }[]): AsyncGenerator<string> {
  const messages = [
    { role: "system", content: "Voce e um assistente juridico. Responda em portugues do Brasil de forma clara e profissional." },
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: msg },
  ];

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${import.meta.env.VITE_GROQ_API_KEY}` },
      body: JSON.stringify({
        model: "llama-3.1-8b-instant",
        messages,
        max_tokens: MAX_TOKENS.groq,
        temperature: 0.4,
        stream: true  // HABILITADO STREAMING
      }),
    });

    if (!res.ok) throw new Error(`Groq HTTP ${res.status}`);

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.trim().startsWith("data: ")) {
            const dataStr = line.slice(6).trim();
            if (dataStr === "[DONE]") return;
            try {
              const data = JSON.parse(dataStr);
              const content = data?.choices?.[0]?.delta?.content;
              if (content) yield content;
            } catch {}
          }
        }
      }
    }
  } catch (e: any) {
    throw new Error(e?.message || "Erro Groq");
  }
}

async function* streamOpenRouter(msg: string, history: { role: string; content: string }[]): AsyncGenerator<string> {
  const messages = [
    { role: "system", content: "Voce e um assistente juridico. Responda em portugues do Brasil." },
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: msg },
  ];

  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${import.meta.env.VITE_OPENROUTER_API_KEY}` },
      body: JSON.stringify({
        model: "nvidia/nemotron-3-super-120b-a12b:free",
        messages,
        max_tokens: MAX_TOKENS.openrouter,
        temperature: 0.4,
        stream: true  // HABILITADO STREAMING
      }),
    });

    if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`);

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.trim().startsWith("data: ")) {
            const dataStr = line.slice(6).trim();
            if (dataStr === "[DONE]") return;
            try {
              const data = JSON.parse(dataStr);
              const content = data?.choices?.[0]?.delta?.content;
              if (content) yield content;
            } catch {}
          }
        }
      }
    }
  } catch (e: any) {
    throw new Error(e?.message || "Erro OpenRouter");
  }
}

async function* streamClaudeFCC(msg: string, history: { role: string; content: string }[]): AsyncGenerator<string> {
  const systemPrompt = "Voce e um assistente juridico inteligente. Responda de forma clara, objetiva e profissional em portugues do Brasil.";
  const apiMessages = [
    ...history.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
    { role: "user", content: msg },
  ];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUTS["claude-fcc"]);

  try {
    const res = await fetch(`${FCC_URL}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": FCC_AUTH_TOKEN,
        "Authorization": `Bearer ${FCC_AUTH_TOKEN}`,
        "anthropic-version": "2023-06-01",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: FCC_MODEL,
        max_tokens: MAX_TOKENS["claude-fcc"],
        stream: true,  // HABILITADO STREAMING
        system: systemPrompt,
        messages: apiMessages,
      }),
    });

    if (!res.ok) throw new Error(`FCC HTTP ${res.status}`);

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (line.trim().startsWith("event: ")) continue;
          if (line.trim().startsWith("data: ")) {
            const dataStr = line.slice(6).trim();
            if (dataStr === "[DONE]") return;
            try {
              const data = JSON.parse(dataStr);
              if (data.type === "content_block_delta" && data.delta?.text) {
                yield data.delta.text;
              }
            } catch {}
          }
        }
      }
    }
  } catch (e: any) {
    if (e.name !== "AbortError") throw e;
    throw new Error("Timeout Claude FCC");
  } finally {
    clearTimeout(timeout);
  }
}

// Fallback sem streaming para compatibilidade
const callOllama = async (msg: string, history: { role: string; content: string }[]): Promise<string> => {
  let full = "";
  for await (const chunk of streamOllama(msg, history)) full += chunk;
  return full || "Sem resposta do Ollama.";
};

const callGeminiFree = async (msg: string): Promise<string> => {
  let full = "";
  for await (const chunk of streamGemini(msg)) full += chunk;
  return full || "Sem resposta do Gemini.";
};

const callGroqFree = async (msg: string, history: { role: string; content: string }[]): Promise<string> => {
  let full = "";
  for await (const chunk of streamGroq(msg, history)) full += chunk;
  return full || "Sem resposta do Groq.";
};

const callOpenRouterFree = async (msg: string, history: { role: string; content: string }[]): Promise<string> => {
  let full = "";
  for await (const chunk of streamOpenRouter(msg, history)) full += chunk;
  return full || "Sem resposta do OpenRouter.";
};

const callClaudeFCC = async (msg: string, history: { role: string; content: string }[]): Promise<string> => {
  let full = "";
  for await (const chunk of streamClaudeFCC(msg, history)) full += chunk;
  return full || "Sem resposta do Claude FCC.";
};

// ==================== TIPOS ====================

interface AIProvider {
  id: string;
  name: string;
  icon: string;
  color: string;
  border: string;
  stream: (msg: string, history: { role: string; content: string }[]) => AsyncGenerator<string>;
  fallback: (msg: string, history: { role: string; content: string }[]) => Promise<string>;
  avatar?: string;
  priority: number; // Menor = mais priorit\u00E1rio (r\u00E1pido primeiro)
}

const PROVIDERS: AIProvider[] = [
  {
    id: "groq",
    name: "Groq/Llama",
    icon: "\u26A1",
    color: "#f97316",
    border: "#ea580c",
    stream: streamGroq,
    fallback: callGroqFree,
    priority: 1  // MAIS R\u00C1PIDO - PRIORIDADE 1
  },
  {
    id: "gemini",
    name: "Gemini",
    icon: "\u2728",
    color: "#3b82f6",
    border: "#2563eb",
    stream: streamGemini,
    fallback: callGeminiFree,
    priority: 2  // R\u00C1PIDO - PRIORIDADE 2
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    icon: "\uD83C\uDF10",
    color: "#8b5cf6",
    border: "#7c3aed",
    stream: streamOpenRouter,
    fallback: callOpenRouterFree,
    priority: 3  // M\u00C9DIO - PRIORIDADE 3
  },
  {
    id: "ollama",
    name: "Ollama Local",
    icon: "\uD83C\uDFE0",
    color: "#10b981",
    border: "#059669",
    stream: streamOllama,
    fallback: callOllama,
    priority: 4  // MAIS LENTO - PRIORIDADE 4
  },
  {
    id: "claude-fcc",
    name: "Claude",
    icon: "",
    color: "#d97706",
    border: "#b45309",
    stream: streamClaudeFCC,
    fallback: callClaudeFCC,
    avatar: "https://www.anthropic.com/images/icons/claude-app.svg",
    priority: 5  // MAIS LENTO - PRIORIDADE 5
  },
];

// Ordenar por prioridade (r\u00E1pidos primeiro)
const SORTED_PROVIDERS = [...PROVIDERS].sort((a, b) => a.priority - b.priority);

interface Message {
  role: "user" | "assistant";
  content: string;
  isStreaming?: boolean;
}

const Panel = ({ onClose }: { onClose: () => void }) => {
  const [input, setInput] = useState("");
  const [histories, setHistories] = useState<Record<string, Message[]>>(() => {
    const h: Record<string, Message[]> = {};
    SORTED_PROVIDERS.forEach((p) => (h[p.id] = []));
    return h;
  });
  const [streaming, setStreaming] = useState<Record<string, boolean>>(() => {
    const s: Record<string, boolean> = {};
    SORTED_PROVIDERS.forEach((p) => (s[p.id] = false));
    return s;
  });
  const [completed, setCompleted] = useState<Record<string, boolean>>(() => {
    const c: Record<string, boolean> = {};
    SORTED_PROVIDERS.forEach((p) => (c[p.id] = false));
    return c;
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [enabled, setEnabled] = useState<Record<string, boolean>>(() => {
    const e: Record<string, boolean> = {};
    SORTED_PROVIDERS.forEach((p) => (e[p.id] = true));
    return e;
  });
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const abortControllers = useRef<Record<string, AbortController>>({});
  const responseBuffers = useRef<Record<string, string>>({});

  useEffect(() => {
    if (inputRef.current) inputRef.current.focus();
  }, []);

  useEffect(() => {
    Object.keys(scrollRefs.current).forEach((id) => {
      scrollRefs.current[id]?.scrollTo(0, scrollRefs.current[id]?.scrollHeight || 0);
    });
  }, [histories]);

  // Limpar buffers ao iniciar nova mensagem
  const resetBuffers = useCallback(() => {
    responseBuffers.current = {};
    SORTED_PROVIDERS.forEach((p) => (responseBuffers.current[p.id] = ""));
  }, []);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text) return;
    setInput("");
    const userMsg: Message = { role: "user", content: text };

    // Reset estado
    resetBuffers();
    setErrors({});
    setCompleted((prev) => {
      const next = { ...prev };
      SORTED_PROVIDERS.forEach((p) => (next[p.id] = false));
      return next;
    });
    setStreaming((prev) => {
      const next = { ...prev };
      SORTED_PROVIDERS.forEach((p) => (next[p.id] = false));
      return next;
    });

    // Adicionar mensagem do usuário a todos históricos
    const newHistories = { ...histories };
    SORTED_PROVIDERS.forEach((p) => {
      newHistories[p.id] = [...newHistories[p.id], userMsg];
    });
    setHistories(newHistories);

    // Enviar para cada provedor HABILITADO em paralelo com streaming
    const enabledProviders = SORTED_PROVIDERS.filter((p) => enabled[p.id]);

    enabledProviders.forEach((prov) => {
      const controller = new AbortController();
      abortControllers.current[prov.id] = controller;

      // Iniciar streaming
      setStreaming((prev) => ({ ...prev, [prov.id]: true }));

      // Histórico para este provedor (sem a mensagem do usuário que acabamos de adicionar)
      const h = histories[prov.id] || [];

      // Função de streaming com fallback
      const runStream = async () => {
        let hasError = false;
        try {
          for await (const chunk of prov.stream(text, h)) {
            if (controller.signal.aborted) break;

            responseBuffers.current[prov.id] += chunk;

            // Atualizar UI incrementalmente - MOSTRA CONFORME CHEGA
            setHistories((prev) => {
              const currentHistory = prev[prov.id] || [];
              const lastMsg = currentHistory[currentHistory.length - 1];

              // Se último é assistant e está streaming, atualiza
              if (lastMsg && lastMsg.role === "assistant" && lastMsg.isStreaming) {
                const updated = [...currentHistory];
                updated[updated.length - 1] = {
                  ...lastMsg,
                  content: responseBuffers.current[prov.id]
                };
                return { ...prev, [prov.id]: updated };
              }

              // Senão, adiciona nova mensagem streaming
              return {
                ...prev,
                [prov.id]: [...currentHistory, {
                  role: "assistant",
                  content: responseBuffers.current[prov.id],
                  isStreaming: true
                }]
              };
            });
          }
        } catch (err: any) {
          hasError = true;
          if (err.name !== "AbortError" && !controller.signal.aborted) {
            console.warn(`${prov.name} streaming falhou, tentando fallback:`, err.message);

            // Tentar fallback não-streaming
            try {
              const fallbackResponse = await prov.fallback(text, h);
              responseBuffers.current[prov.id] = fallbackResponse;

              setHistories((prev) => ({
                ...prev,
                [prov.id]: [
                  ...(prev[prov.id] || []).filter(m => !(m.role === "assistant" && m.isStreaming)),
                  { role: "assistant", content: fallbackResponse, isStreaming: false }
                ]
              }));
            } catch (fallbackErr: any) {
              setErrors((prev) => ({ ...prev, [prov.id]: fallbackErr?.message || "Erro desconhecido" }));
              setHistories((prev) => ({
                ...prev,
                [prov.id]: [
                  ...(prev[prov.id] || []).filter(m => !(m.role === "assistant" && m.isStreaming)),
                  { role: "assistant", content: "Erro: " + (fallbackErr?.message || "falha"), isStreaming: false }
                ]
              }));
            }
          }
        } finally {
          if (!controller.signal.aborted && !hasError) {
            // Marcar como completo
            setCompleted((prev) => ({ ...prev, [prov.id]: true }));
            setHistories((prev) => {
              const currentHistory = prev[prov.id] || [];
              const lastMsg = currentHistory[currentHistory.length - 1];
              if (lastMsg && lastMsg.role === "assistant" && lastMsg.isStreaming) {
                const updated = [...currentHistory];
                updated[updated.length - 1] = {
                  ...lastMsg,
                  isStreaming: false
                };
                return { ...prev, [prov.id]: updated };
              }
              return prev;
            });
          }
          setStreaming((prev) => ({ ...prev, [prov.id]: false }));
        }
      };

      runStream();
    });
  }, [input, histories, enabled, resetBuffers]);

  // Cancelar todos os streams em andamento
  const cancelAll = useCallback(() => {
    Object.values(abortControllers.current).forEach((c) => c?.abort());
    setStreaming((prev) => {
      const next = { ...prev };
      SORTED_PROVIDERS.forEach((p) => (next[p.id] = false));
      return next;
    });
  }, []);

  const toggleAI = (id: string) => setEnabled((p) => ({ ...p, [id]: !p[id] }));

  const clearAll = () => {
    cancelAll();
    const h: Record<string, Message[]> = {};
    SORTED_PROVIDERS.forEach((p) => (h[p.id] = []));
    setHistories(h);
    setErrors({});
    setCompleted((prev) => {
      const next = { ...prev };
      SORTED_PROVIDERS.forEach((p) => (next[p.id] = false));
      return next;
    });
  };

  const activeCount = Object.values(enabled).filter(Boolean).length;
  const anyStreaming = Object.values(streaming).some(Boolean);
  const anyCompleted = Object.values(completed).some(Boolean);

  return (
    <div style={{
      position: "fixed", top: 0, right: 0, bottom: 0,
      width: "min(95vw, 900px)", zIndex: 9999,
      display: "flex", flexDirection: "column",
      background: "#1a1614", borderLeft: "1px solid #3E362A",
      boxShadow: "-8px 0 30px rgba(0,0,0,0.5)"
    }}>
      {/* Header */}
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        padding: "10px 16px", background: "#2B2624",
        borderBottom: "1px solid #3E362A", flexShrink: 0
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 18 }}>🤖</span>
          <span style={{ color: "#F4F0EA", fontWeight: 600, fontSize: 14 }}>Conversa com todas as IAs</span>
          <span style={{ fontSize: 10, background: "rgba(59,130,246,0.3)", color: "#93c5fd", padding: "2px 8px", borderRadius: 12 }}>
            {activeCount} ativas
          </span>
          {anyStreaming && (
            <span style={{ fontSize: 10, background: "rgba(249,115,22,0.3)", color: "#fb923c", padding: "2px 8px", borderRadius: 12, animation: "pulse 1s infinite" }}>
              ⚡ Streaming
            </span>
          )}
          {anyCompleted && !anyStreaming && (
            <span style={{ fontSize: 10, background: "rgba(16,185,129,0.3)", color: "#34d399", padding: "2px 8px", borderRadius: 12 }}>
              ✓ Concluído
            </span>
          )}
        </div>
        <div style={{ display: "flex", gap: 4 }}>
          <button onClick={cancelAll} disabled={!anyStreaming} style={{
            padding: 6, borderRadius: 6, background: "none", border: "none",
            color: anyStreaming ? "#f97316" : "#5E5241", cursor: anyStreaming ? "pointer" : "not-allowed",
            fontSize: 14, opacity: anyStreaming ? 1 : 0.5
          }} title="Cancelar streaming">
            ⏹
          </button>
          <button onClick={clearAll} style={{ padding: 6, borderRadius: 6, background: "none", border: "none", color: "#A4927A", cursor: "pointer", fontSize: 14 }} title="Limpar">🗑</button>
          <button onClick={onClose} style={{ padding: 6, borderRadius: 6, background: "none", border: "none", color: "#A4927A", cursor: "pointer", fontSize: 16 }}>✕</button>
        </div>
      </div>

      {/* Style para animação pulse */}
      <style>{`
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
      `}</style>

      {/* Toggles - ordenados por prioridade (rápidos primeiro) */}
      <div style={{ display: "flex", gap: 6, padding: "6px 12px", background: "rgba(43,38,36,0.5)", borderBottom: "1px solid rgba(62,54,42,0.5)", flexShrink: 0, overflowX: "auto" }}>
        {SORTED_PROVIDERS.map((p) => (
          <button key={p.id} onClick={() => toggleAI(p.id)}
            style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 10px", borderRadius: 20, fontSize: 11, fontWeight: 500, border: "none", cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0,
              background: enabled[p.id] ? p.color : "#5E5241", color: enabled[p.id] ? "#fff" : "#A4927A" }}>
            <span>{p.icon}</span> {p.name}
            {streaming[p.id] && <span style={{ animation: "pulse 0.8s infinite" }}>⚡</span>}
            {completed[p.id] && !streaming[p.id] && <span>✓</span>}
            {errors[p.id] && <span style={{ color: "#f87171" }}>⚠</span>}
          </button>
        ))}
      </div>

      {/* Columns */}
      <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
        {SORTED_PROVIDERS.map((p) => (
          <div key={p.id} style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, borderRight: "1px solid rgba(255,255,255,0.05)" }}>
            {/* Column header */}
            <div style={{
              display: "flex", alignItems: "center", gap: 6, padding: "6px 10px",
              background: streaming[p.id] ? `${p.color}CC` : p.color,
              color: "#fff", fontSize: 11, fontWeight: 600, flexShrink: 0,
              transition: "background 0.3s"
            }}>
              <span>{p.icon}</span>
              <span>{p.name}</span>
              <span style={{ marginLeft: "auto", fontSize: 9, opacity: 0.8 }}>Pri: {p.priority}</span>
              {streaming[p.id] && <span style={{ marginLeft: "auto", animation: "pulse 0.8s infinite" }}>⚡</span>}
              {completed[p.id] && !streaming[p.id] && <span style={{ marginLeft: "auto" }}>✓</span>}
              {errors[p.id] && <span style={{ marginLeft: "auto", color: "#fecaca" }}>⚠</span>}
            </div>
            {/* Messages */}
            <div ref={(el) => { scrollRefs.current[p.id] = el; }} style={{ flex: 1, overflowY: "auto", padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6, background: "rgba(26,22,20,0.5)" }}>
              {(histories[p.id] || []).length === 0 && !streaming[p.id] && !completed[p.id] && (
                <div style={{ color: "#A4927A", fontSize: 11, textAlign: "center", marginTop: 32, fontStyle: "italic" }}>Envie uma mensagem para comparar</div>
              )}
              {(histories[p.id] || []).map((m, i) => (
                <div key={i} style={{
                  fontSize: 12, lineHeight: 1.5, borderRadius: 8, padding: "6px 10px", maxWidth: "100%", whiteSpace: "pre-wrap", wordBreak: "break-word",
                  background: m.role === "user" ? "rgba(59,130,246,0.2)" : (m.isStreaming ? "rgba(249,115,22,0.1)" : "rgba(255,255,255,0.05)"),
                  color: m.role === "user" ? "#93c5fd" : (m.isStreaming ? "#fb923c" : "#E8E2D9"),
                  marginLeft: m.role === "user" ? 16 : 0, marginRight: m.role === "assistant" ? 16 : 0,
                  border: m.isStreaming ? "1px solid rgba(249,115,22,0.3)" : "none",
                  transition: "background 0.2s",
                }}>{m.content}</div>
              ))}
              {streaming[p.id] && !histories[p.id]?.some(m => m.role === "assistant" && m.isStreaming) && (
                <div style={{ color: "#fb923c", fontSize: 11, fontStyle: "italic" }}>⚡ Iniciando streaming...</div>
              )}
              {errors[p.id] && (
                <div style={{ color: "#f87171", fontSize: 11, fontStyle: "italic" }}>⚠ {errors[p.id]}</div>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Input */}
      <div style={{ padding: "10px 12px", background: "#2B2624", borderTop: "1px solid #3E362A", flexShrink: 0 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
          <textarea ref={inputRef} value={input} onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
            placeholder="Digite para todas as IAs... (Enter para enviar, Shift+Enter para nova linha)"
            rows={1}
            style={{ flex: 1, background: "#5E5241", color: "#F4F0EA", fontSize: 13, borderRadius: 8, padding: "8px 10px", border: "1px solid #81715A", resize: "none", outline: "none", minHeight: 38, fontFamily: "inherit" }} />
          <button onClick={send} disabled={!input.trim() || anyStreaming}
            style={{ width: 38, height: 38, borderRadius: 8, background: anyStreaming ? "#5E5241" : "#2563eb", color: "#fff", border: "none", cursor: anyStreaming ? "not-allowed" : "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, opacity: (!input.trim() || anyStreaming) ? 0.4 : 1, transition: "background 0.2s" }}>
            {anyStreaming ? "⏹" : "➤"}
          </button>
        </div>
        <div style={{ fontSize: 10, color: "#A4927A", marginTop: 4, textAlign: "center" }}>
          Envia para {activeCount} IA{activeCount !== 1 ? "s" : ""} em paralelo com streaming • Rápidas primeiro (Groq → Gemini → OpenRouter → Ollama → Claude)
        </div>
      </div>
    </div>
  );
};

export const MultiAISidePanel = () => {
  const [open, setOpen] = useState(false);
  const activeCount = SORTED_PROVIDERS.length;

  const bubble = (
    <button
      onClick={() => setOpen(true)}
      aria-label="Abrir conversa com todas as IAs"
      data-testid="multi-ai-bubble"
      style={{
        position: "fixed", left: 20, bottom: 80, zIndex: 9998,
        width: 56, height: 56, borderRadius: "50%",
        background: "#2563eb", color: "#fff", border: "none", cursor: "pointer",
        boxShadow: "0 4px 20px rgba(37,99,235,0.5)",
        display: "flex", alignItems: "center", justifyContent: "center",
      }}
    >
      <span style={{ fontSize: 24 }}>🤖</span>
      <span style={{ position: "absolute", top: -4, right: -4, width: 18, height: 18, borderRadius: "50%", background: "#34d399", color: "#1a1614", fontSize: 10, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>
        {activeCount}
      </span>
    </button>
  );

  return createPortal(
    <>
      {bubble}
      {open && <Panel onClose={() => setOpen(false)} />}
    </>,
    document.body
  );
};

export default MultiAISidePanel;
