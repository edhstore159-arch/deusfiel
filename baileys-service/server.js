/**
 * Baileys WhatsApp Sidecar for LegalFlow / Espírito Santo AI
 * - Connects to WhatsApp via QR or pairing code (Baileys)
 * - Exposes minimal HTTP API for the FastAPI backend
 * - Forwards inbound messages to the backend webhook
 *
 * WhatsApp may route new/unknown contacts via @lid (anonymous linked-device
 * identifiers). Always forward the original remoteJid and reply to that exact
 * jid instead of rebuilding a phone jid from lid digits.
 */
const path = require("path");
const express = require("express");
const QRCode = require("qrcode");
const axios = require("axios");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
} = require("@whiskeysockets/baileys");

// Render (and most PaaS) inject PORT; it MUST take precedence over BAILEYS_PORT,
// otherwise the app listens on a port the platform router never reaches.
const PORT = parseInt(process.env.PORT || process.env.BAILEYS_PORT || "8002", 10);
const AUTH_DIR = process.env.BAILEYS_AUTH_DIR || path.join(__dirname, "auth_info");
const INTERNAL_TOKEN = process.env.BAILEYS_INTERNAL_TOKEN || "legalflow-baileys-2026";
const KEEP_ALIVE_INTERVAL_MS = parseInt(process.env.KEEP_ALIVE_INTERVAL_MS || "25000", 10);
const CONNECT_TIMEOUT_MS = parseInt(process.env.CONNECT_TIMEOUT_MS || "60000", 10);
const BACKEND_WEBHOOK =
  process.env.BACKEND_WEBHOOK ||
  "http://localhost:8001/api/whatsapp/webhook/baileys";
// Optional number in international format, digits only (country code + number).
// If unset, the QR flow remains available through the /qr endpoint.
const PAIRING_PHONE = String(process.env.BAILEYS_PAIRING_PHONE || "").replace(/\D/g, "");

const logger = pino({ level: "warn" });

let sock = null;
let qrRaw = null; // string from baileys
let qrDataUri = null; // base64 image
let qrGeneratedAt = null; // timestamp ms (Date.now()) — para mostrar idade do QR
let connectionState = "close"; // 'close' | 'connecting' | 'open' | 'conflicted'
let lastError = null;
let me = null;
let reconnectAttempts = 0;
const MAX_BACKOFF_MS = 60_000; // max 1min between tries

// phone(digits) -> last-seen original remoteJid (for reply routing).
// Essential to handle @lid contacts: replying to a rebuilt
// `${digits}@s.whatsapp.net` creates a NEW fake chat instead of continuing
// the original conversation. We reply to the exact jid we received from.
const jidRouteCache = new Map();

function jidToPhone(jid) {
  if (!jid) return "";
  return String(jid).split("@")[0].split(":")[0];
}

/**
 * Extract the best phone identifier for a given message.
 * For @lid messages (new WhatsApp anonymous routing), the real phone jid
 * may live in senderPn / participantPn / keyAlt. We fall back to the lid
 * digits ONLY for display — routing always uses the original jid.
 */
function resolvePhoneAndJid(msg) {
  const key = msg.key || {};
  const remoteJid = key.remoteJid || "";
  // Prefer a verified phone jid when present (newer Baileys fields)
  const senderPn = msg.senderPn || key.senderPn || null;
  const participantPn = msg.participantPn || key.participantPn || null;
  const altJid = key.remoteJidAlt || null;
  let phoneJid = null;
  for (const cand of [senderPn, participantPn, altJid]) {
    if (cand && typeof cand === "string" && cand.endsWith("@s.whatsapp.net")) {
      phoneJid = cand;
      break;
    }
  }
  // Phone for display/storage: prefer the real phone jid, else lid digits
  const displayJid = phoneJid || remoteJid;
  const phone = jidToPhone(displayJid);
  return {
    phone,
    remoteJid, // where to REPLY (original routing, never rebuilt)
    phoneJid, // real phone jid if resolvable
    isLid: remoteJid.endsWith("@lid"),
  };
}

async function startSock() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({
    version: [2, 3000, 1015901307],
  }));

  const currentSock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.appropriate("LegalFlow"),
    logger,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    // Preview env (sem disco persistente) tem latência alta para o app-state
    // sync. O default de 60s causa timeout no 'init queries' → stream errored
    // 515 → loop infinito de reconexão sem nunca chegar a 'open'. Aumentamos
    // para 120s e damos tempo ao handshake.
    defaultQueryTimeoutMs: 120_000,
    keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    // Ignora status@broadcast no Signal layer (impede PreKeyError em massa)
    shouldIgnoreJid: (jid) => {
      if (!jid) return false;
      if (jid === "status@broadcast") return true;
      if (jid.endsWith("@broadcast")) return true;
      return false;
    },
    // Para retransmissão de mensagens: retornamos undefined (Baileys aceita)
    getMessage: async () => undefined,
    retryRequestDelayMs: 350,
    // printQRInTerminal foi removido por ser deprecated. QR continua disponível
    // pela API autenticada /api/whatsapp/baileys/qr.
  });

  sock = currentSock;

  currentSock.ev.on("creds.update", saveCreds);

  currentSock.ev.on("connection.update", async (update) => {
    // Ignora eventos de sockets antigos após reconnect/refresh manual.
    if (sock !== currentSock) return;

    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      qrRaw = qr;
      try {
        qrDataUri = await QRCode.toDataURL(qr, { margin: 1, scale: 6 });
      } catch (e) {
        qrDataUri = null;
      }
      qrGeneratedAt = Date.now();
      connectionState = "connecting";
      console.log("[baileys] QR generated (available via /api/whatsapp/baileys/qr)");
    }
    if (connection) {
      connectionState = connection;
    }
    if (connection === "open") {
      qrRaw = null;
      qrDataUri = null;
      qrGeneratedAt = null;
      lastError = null;
      reconnectAttempts = 0; // reset backoff on success
      me = currentSock.user || null;
      console.log("[baileys] connected as", me?.id);
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      lastError = lastDisconnect?.error?.message || null;
      const loggedOut = code === DisconnectReason.loggedOut;
      // Detecta "stream replaced" (code 440 / conflict:replaced)
      const replaced = code === 440 || /replaced|conflict/i.test(lastError || "");
      // Detecta "QR refs attempts ended" — Baileys gerou 5 QRs sem scan; sessao morta
      const qrEnded = /QR refs attempts ended|QR refs/i.test(lastError || "");
      console.log("[baileys] connection closed", { code, loggedOut, replaced, qrEnded, attempts: reconnectAttempts });
      if (loggedOut || qrEnded) {
        // qrEnded é tratado igual loggedOut: limpa auth e re-inicia fresco
        console.log("[baileys] resetting session (logged out or QR expired)");
        try {
          const fs = require("fs");
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          fs.mkdirSync(AUTH_DIR, { recursive: true });
        } catch (_) {}
        qrRaw = null;
        qrDataUri = null;
        qrGeneratedAt = null;
        me = null;
        reconnectAttempts = 0;
        setTimeout(startSock, 1500);
      } else if (replaced) {
        console.warn("[baileys] SESSION CONFLICT: outra instancia Baileys esta logada. Pausando reconexao.");
        connectionState = "conflicted";
        lastError = "Sessão em uso em outro servidor. Desconecte o outro Baileys ou clique em Logout aqui e escaneie o QR novamente.";
        me = null;
      } else {
        reconnectAttempts += 1;
        const delay = Math.min(MAX_BACKOFF_MS, 3000 * Math.pow(2, Math.min(reconnectAttempts - 1, 5)));
        console.log(`[baileys] reconectando em ${Math.round(delay/1000)}s (tentativa ${reconnectAttempts})`);
        setTimeout(startSock, delay);
      }
    }
  });

  currentSock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (msg.key?.fromMe) continue;
        const remote = msg.key?.remoteJid || "";
        if (remote.endsWith("@g.us")) continue; // ignore groups
        if (remote.endsWith("@broadcast")) continue;
        if (remote === "status@broadcast") continue;

        const { phone, remoteJid, phoneJid, isLid } = resolvePhoneAndJid(msg);
        if (!phone) continue;

        // Cache routing so /send-text can reply to the EXACT original jid
        // (prevents creating phantom chats with lid-derived fake numbers)
        jidRouteCache.set(phone, remoteJid);
        if (phoneJid) jidRouteCache.set(jidToPhone(phoneJid), remoteJid);

        const m = msg.message;
        let text = "";
        let audioBase64 = null;
        let audioMime = null;
        let imageBase64 = null;
        let imageMime = null;
        let imageCaption = null;
        if (m.conversation) text = m.conversation;
        else if (m.extendedTextMessage?.text) text = m.extendedTextMessage.text;
        else if (m.imageMessage) {
          imageCaption = m.imageMessage.caption || null;
          text = imageCaption || "[Imagem recebida]";
          try {
            const buf = await downloadMediaMessage(msg, "buffer", {}, { logger });
            imageBase64 = Buffer.from(buf).toString("base64");
            imageMime = m.imageMessage.mimetype || "image/jpeg";
          } catch (e) {
            console.warn("[baileys] image download failed:", e.message);
          }
        }
        else if (m.audioMessage) {
          try {
            const buf = await downloadMediaMessage(msg, "buffer", {}, { logger });
            audioBase64 = Buffer.from(buf).toString("base64");
            audioMime = m.audioMessage.mimetype || "audio/ogg; codecs=opus";
            text = "[Áudio recebido]";
          } catch (e) {
            console.warn("[baileys] audio download failed:", e.message);
            text = "[Áudio recebido - falha ao baixar]";
          }
        }
        else if (m.documentMessage) {
          // tambem baixa documentos (PDFs, etc) se forem imagens convertidas
          const docMime = m.documentMessage.mimetype || "";
          if (docMime.startsWith("image/")) {
            try {
              const buf = await downloadMediaMessage(msg, "buffer", {}, { logger });
              imageBase64 = Buffer.from(buf).toString("base64");
              imageMime = docMime;
              imageCaption = m.documentMessage.caption || m.documentMessage.fileName || null;
              text = imageCaption || "[Documento-imagem recebido]";
            } catch (e) {
              text = "[Documento recebido]";
            }
          } else {
            text = `[Documento: ${m.documentMessage.fileName || "arquivo"}]`;
          }
        }
        else if (m.videoMessage) text = "[Vídeo recebido]";
        else if (m.stickerMessage) text = "[Sticker]";
        else continue;

        const payload = {
          token: INTERNAL_TOKEN,
          phone,
          jid: remoteJid,
          phone_jid: phoneJid || null,
          is_lid: isLid,
          name: msg.pushName || phone,
          text,
          audio_base64: audioBase64,
          audio_mime: audioMime,
          image_base64: imageBase64,
          image_mime: imageMime,
          image_caption: imageCaption,
          message_id: msg.key.id,
          timestamp: msg.messageTimestamp,
        };
        try {
          await axios.post(BACKEND_WEBHOOK, payload, { timeout: 20000, maxBodyLength: 50 * 1024 * 1024 });
        } catch (err) {
          console.warn("[baileys] forward to backend failed:", err.message);
        }
      } catch (e) {
        console.error("[baileys] msg handler error", e);
      }
    }
  });

  // Request a pairing code only when explicitly configured and no session exists.
  // If this fails, the normal QR flow remains available.
  if (PAIRING_PHONE && !currentSock.authState.creds.registered) {
    try {
      const code = await currentSock.requestPairingCode(PAIRING_PHONE);
      console.log("[baileys] PAIRING CODE:", code);
    } catch (e) {
      console.warn("[baileys] pairing code failed:", e.message);
    }
  }
}

// HTTP API
const app = express();
app.use(express.json({ limit: "4mb" }));

// CORS — the dashboard (deusfiel.onrender.com) calls this service directly.
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", process.env.CORS_ORIGIN || "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.header(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, x-internal-token, apikey, x-client-info",
  );
  res.header("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function extractToken(req) {
  const headerToken = req.header("x-internal-token");
  if (headerToken) return headerToken;
  const auth = req.header("authorization") || "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  if (typeof req.query?.token === "string") return req.query.token;
  return "";
}

function authMiddleware(req, res, next) {
  if (extractToken(req) !== INTERNAL_TOKEN) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }
  next();
}

// Root route for health check
app.get("/", (_req, res) => res.json({ ok: true, service: "baileys", version: "1.0.0" }));
app.get("/health", (_req, res) => res.json({ ok: true, service: "baileys" }));

// Frontend expects paths under /api/whatsapp/baileys/
const BAILEYS_PREFIX = "/api/whatsapp/baileys";

app.get(`${BAILEYS_PREFIX}/status`, authMiddleware, (_req, res) => {
  const qrAgeMs = qrGeneratedAt ? Date.now() - qrGeneratedAt : null;
  res.json({
    ok: true,
    connected: connectionState === "open",
    state: connectionState,
    me: me ? { id: me.id, name: me.name } : null,
    has_qr: !!qrDataUri,
    qr_available: !!qrDataUri,
    qr_expires_in_s: qrAgeMs !== null ? Math.max(0, 60 - Math.round(qrAgeMs / 1000)) : null,
    last_error: lastError,
  });
});

app.get(`${BAILEYS_PREFIX}/qr`, authMiddleware, (_req, res) => {
  const qrAgeMs = qrGeneratedAt ? Date.now() - qrGeneratedAt : null;
  res.json({
    ok: true,
    connected: connectionState === "open",
    state: connectionState,
    qr: qrDataUri,
    qr_raw: qrRaw,
    qr_age_s: qrAgeMs !== null ? Math.round(qrAgeMs / 1000) : null,
    qr_expires_in_s: qrAgeMs !== null ? Math.max(0, 60 - Math.round(qrAgeMs / 1000)) : null,
  });
});

/**
 * POST /reconnect — força nova sessão (apaga auth_info + reinicia).
 * Matches frontend endpoint EP_RESTART = "/api/whatsapp/baileys/reconnect"
 */
app.post(`${BAILEYS_PREFIX}/reconnect`, authMiddleware, async (_req, res) => {
  try {
    if (sock) {
      try { await sock.end(); } catch (_) {}
    }
    const fs = require("fs");
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch (_) {}
    qrRaw = null;
    qrDataUri = null;
    qrGeneratedAt = null;
    connectionState = "close";
    lastError = null;
    me = null;
    reconnectAttempts = 0;
    jidRouteCache.clear();
    setTimeout(startSock, 1000);
    res.json({ ok: true, message: "Sessão zerada. Em ~5s aparece um novo QR." });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * POST /refresh — reinicia o socket SEM apagar auth_info (mantém a sessão).
 * Se já houver sessão registrada, reconecta sem QR; se não, gera um QR novo.
 */
app.post(`${BAILEYS_PREFIX}/refresh`, authMiddleware, async (_req, res) => {
  try {
    if (sock) {
      try { await sock.end(); } catch (_) {}
    }
    qrRaw = null;
    qrDataUri = null;
    qrGeneratedAt = null;
    connectionState = "close";
    lastError = null;
    reconnectAttempts = 0;
    setTimeout(startSock, 500);
    res.json({ ok: true, message: "Conexão reiniciada. Se necessário, um novo QR aparecerá." });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post(`${BAILEYS_PREFIX}/logout`, authMiddleware, async (_req, res) => {
  try {
    if (sock) {
      try {
        await sock.logout();
      } catch (_) {}
    }
    const fs = require("fs");
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch (_) {}
    qrRaw = null;
    qrDataUri = null;
    connectionState = "close";
    me = null;
    jidRouteCache.clear();
    setTimeout(startSock, 1500);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Keep /restart as alias for backward compatibility
app.post("/restart", authMiddleware, async (_req, res) => {
  try {
    if (sock) {
      try { await sock.end(); } catch (_) {}
    }
    const fs = require("fs");
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch (_) {}
    qrRaw = null;
    qrDataUri = null;
    qrGeneratedAt = null;
    connectionState = "close";
    lastError = null;
    me = null;
    reconnectAttempts = 0;
    jidRouteCache.clear();
    setTimeout(startSock, 1000);
    res.json({ ok: true, message: "Sessão zerada. Em ~5s aparece um novo QR." });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * Resolve the best JID to send to.
 * Priority:
 *   1) explicit jid passed by caller (from the webhook payload) — e.g. @lid
 *   2) cached jid from the last inbound message for this phone
 *   3) fallback ${digits}@s.whatsapp.net (only valid for real phone numbers)
 */
function resolveSendJid({ jid, phone }) {
  if (jid && typeof jid === "string" && jid.includes("@")) return jid;
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return null;
  const cached = jidRouteCache.get(digits);
  if (cached) return cached;
  return `${digits}@s.whatsapp.net`;
}

app.post("/send-text", authMiddleware, async (req, res) => {
  if (!sock || connectionState !== "open") {
    return res.status(503).json({ ok: false, error: "not-connected", state: connectionState });
  }
  const { phone, text, jid: explicitJid } = req.body || {};
  if ((!phone && !explicitJid) || !text) {
    return res.status(400).json({ ok: false, error: "phone|jid and text required" });
  }
  try {
    const jid = resolveSendJid({ jid: explicitJid, phone });
    if (!jid) {
      return res.status(400).json({ ok: false, error: "could not resolve target jid" });
    }
    const r = await sock.sendMessage(jid, { text });
    res.json({ ok: true, message_id: r?.key?.id, jid });
  } catch (e) {
    console.error("[baileys] send error", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/send-audio", authMiddleware, async (req, res) => {
  if (!sock || connectionState !== "open") {
    return res.status(503).json({ ok: false, error: "not-connected", state: connectionState });
  }
  const { phone, audio_base64, mime, jid: explicitJid } = req.body || {};
  if ((!phone && !explicitJid) || !audio_base64) {
    return res.status(400).json({ ok: false, error: "phone|jid and audio_base64 required" });
  }
  try {
    const jid = resolveSendJid({ jid: explicitJid, phone });
    if (!jid) {
      return res.status(400).json({ ok: false, error: "could not resolve target jid" });
    }
    const buf = Buffer.from(audio_base64, "base64");
    const r = await sock.sendMessage(jid, {
      audio: buf,
      mimetype: mime || "audio/mp4",
      ptt: true,
    });
    res.json({ ok: true, message_id: r?.key?.id, jid });
  } catch (e) {
    console.error("[baileys] send-audio error", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/logout", authMiddleware, async (_req, res) => {
  try {
    if (sock) {
      try {
        await sock.logout();
      } catch (_) {}
    }
    const fs = require("fs");
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch (_) {}
    qrRaw = null;
    qrDataUri = null;
    connectionState = "close";
    me = null;
    jidRouteCache.clear();
    setTimeout(startSock, 1500);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[baileys] HTTP API listening on :${PORT}`);
  startSock().catch((e) => {
    console.error("[baileys] start failed:", e);
    setTimeout(startSock, 5000);
  });
});

process.on("uncaughtException", (e) => console.error("uncaught:", e));
process.on("unhandledRejection", (e) => console.error("unhandled:", e));
