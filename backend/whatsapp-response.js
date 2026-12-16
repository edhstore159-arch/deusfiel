/** Shared validation and bounded waits for secretary responses and delivery. */
export function responseText(value) {
  if (!value || value.error || value.ok === false) return "";
  const candidate = value.response || value.reply || value.choices?.[0]?.message?.content;
  if (typeof candidate !== "string") return "";
  return candidate.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
}

export async function withDeadline(operation, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timeout`)), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function secretaryResponse(edge, fallback, localReply) {
  let result;
  try { result = await withDeadline(edge, 25000, "chat-ai"); } catch { result = null; }
  if (responseText(result)) return { ...result, reply: responseText(result), ok: true };
  try { result = await withDeadline(fallback, 45000, "secretary providers"); } catch { result = null; }
  if (responseText(result)) return { ...result, reply: responseText(result), ok: true };
  return { ok: true, provider: "local_fallback", fallback: true, reply: localReply() };
}

export async function sendSidecarText({ baseUrl, token, phone, jid, text }, fetcher = fetch) {
  if (!baseUrl) throw new Error("BAILEYS_URL não configurada");
  const response = await fetcher(`${baseUrl.replace(/\/+$/, "")}/send-text`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-internal-token": token },
    body: JSON.stringify({ phone, jid, text }), signal: AbortSignal.timeout(20000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.ok === false || body.error || body.success === false || (!body.ok && !body.success && !body.id && !body.key?.id)) {
    throw new Error(`Baileys recusou envio (${response.status})`);
  }
  return body;
}

export function hostedProviders(providers) {
  return providers.filter(provider => provider !== "fcc" && provider !== "ollama");
}
