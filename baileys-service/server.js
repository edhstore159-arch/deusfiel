1| /**
2|  * Baileys WhatsApp Sidecar for LegalFlow / Espírito Santo AI
3|  * - Connects to WhatsApp via QR or pairing code (Baileys)
4|  * - Exposes minimal HTTP API for the FastAPI backend
5|  * - Forwards inbound messages to the backend webhook
6|  * - Persists Baileys auth credentials and keys in Supabase
7|  */
8| const express = require("express");
9| const QRCode = require("qrcode");
10| const axios = require("axios");
11| const pino = require("pino");
12| const {
13|   default: makeWASocket,
14|   DisconnectReason,
15|   fetchLatestBaileysVersion,
16|   Browsers,
17|   downloadMediaMessage,
18| } = require("@whiskeysockets/baileys");
19| const { useSupabaseAuthState, clearSupabaseAuthState } = require("./supabaseAuthState");
20| 
21| // Render injects PORT and it must take precedence over BAILEYS_PORT.
22| const PORT = parseInt(process.env.PORT || process.env.BAILEYS_PORT || "8002", 10);
23| const INTERNAL_TOKEN = process.env.BAILEYS_INTERNAL_TOKEN || "legalflow-baileys-2026";
24| const KEEP_ALIVE_INTERVAL_MS = parseInt(process.env.KEEP_ALIVE_INTERVAL_MS || "25000", 10);
25| const CONNECT_TIMEOUT_MS = parseInt(process.env.CONNECT_TIMEOUT_MS || "60000", 10);
26| const BACKEND_WEBHOOK = process.env.BACKEND_WEBHOOK || "http://localhost:8001/api/whatsapp/webhook/baileys";
27| // Optional international-format phone number, digits only. QR remains available if unset.
28| const PAIRING_PHONE = String(process.env.BAILEYS_PAIRING_PHONE || "").replace(/\D/g, "");
29| 
30| const logger = pino({ level: "warn" });
31| let sock = null;
32| let qrRaw = null;
33| let qrDataUri = null;
34| let qrGeneratedAt = null;
35| let connectionState = "close";
36| let lastError = null;
37| let me = null;
38| let reconnectAttempts = 0;
39| let reconnectTimer = null;
40| const MAX_BACKOFF_MS = 60_000;
41| const jidRouteCache = new Map();
42| 
43| function jidToPhone(jid) {
44|   if (!jid) return "";
45|   return String(jid).split("@")[0].split(":")[0];
46| }
47| 
48| function resolvePhoneAndJid(msg) {
49|   const key = msg.key || {};
50|   const remoteJid = key.remoteJid || "";
51|   const senderPn = msg.senderPn || key.senderPn || null;
52|   const participantPn = msg.participantPn || key.participantPn || null;
53|   const altJid = key.remoteJidAlt || null;
54|   const phoneJid = [senderPn, participantPn, altJid].find(
55|     (candidate) => typeof candidate === "string" && candidate.endsWith("@s.whatsapp.net"),
56|   ) || null;
57|   const phone = jidToPhone(phoneJid || remoteJid);
58|   return { phone, remoteJid, phoneJid, isLid: remoteJid.endsWith("@lid") };
59| }
60| 
61| function scheduleStart(delayMs) {
62|   if (reconnectTimer) clearTimeout(reconnectTimer);
63|   reconnectTimer = setTimeout(() => {
64|     reconnectTimer = null;
65|     startSock().catch((error) => {
66|       console.error("[baileys] start failed:", error);
67|       scheduleStart(5000);
68|     });
69|   }, delayMs);
70| }
71| 
72| async function startSock() {
73|   const auth = await useSupabaseAuthState();
74|   const { version } = await fetchLatestBaileysVersion().catch(() => ({
75|     version: [2, 3000, 1015901307],
76|   }));
77| 
78|   const currentSock = makeWASocket({
79|     version,
80|     auth: auth.state,
81|     browser: Browsers.appropriate("LegalFlow"),
82|     logger,
83|     syncFullHistory: false,
84|     markOnlineOnConnect: false,
85|     defaultQueryTimeoutMs: 120_000,
86|     keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
87|     connectTimeoutMs: CONNECT_TIMEOUT_MS,
88|     shouldIgnoreJid: (jid) => !jid ? false : jid === "status@broadcast" || jid.endsWith("@broadcast"),
89|     getMessage: async () => undefined,
90|     retryRequestDelayMs: 350,
91|   });
92|   sock = currentSock;
93| 
94|   currentSock.ev.on("creds.update", () => {
95|     auth.saveCreds().catch((error) => console.error("[baileys] credential persistence failed:", error.message));
96|   });
97| 
98|   currentSock.ev.on("connection.update", async (update) => {
99|     if (sock !== currentSock) return;
100|     const { connection, lastDisconnect } = update;
101|     let qr = update.qr;
102|     if (qr) {
103|       qr = qr.includes('#') ? qr.split('#').pop() : qr;
104|       qrRaw = qr;
105|       try {
106|         qrDataUri = await QRCode.toDataURL(qr, { margin: 1, scale: 6 });
107|       } catch (error) {
108|         qrDataUri = null;
109|         console.warn("[baileys] QR rendering failed:", error.message);
109|       }
110|       qrGeneratedAt = Date.now();
111|       connectionState = "connecting";
112|       console.log("[baileys] QR generated (available via /api/whatsapp/baileys/qr)");
113|     }
114|     if (connection) connectionState = connection;
115|     if (connection === "open") {
116|       qrRaw = null;
117|       qrDataUri = null;
118|       qrGeneratedAt = null;
119|       lastError = null;
120|       reconnectAttempts = 0;
121|       me = currentSock.user || null;
122|       console.log("[baileys] connected as", me?.id);
123|     }
124|     if (connection !== "close") return;
125| 
126|     const code = lastDisconnect?.error?.output?.statusCode;
127|     lastError = lastDisconnect?.error?.message || null;
128|     const loggedOut = code === DisconnectReason.loggedOut;
129|     const replaced = code === 440 || /replaced|conflict/i.test(lastError || "");
130|     const qrEnded = /QR refs attempts ended|QR refs/i.test(lastError || "");
131|     console.log("[baileys] connection closed", { code, loggedOut, replaced, qrEnded, attempts: reconnectAttempts });
132| 
133|     if (loggedOut || qrEnded) {
134|       console.log("[baileys] clearing expired/invalid Supabase auth state");
135|       try {
136|         await clearSupabaseAuthState();
137|       } catch (error) {
138|         lastError = error.message;
139|         console.error("[baileys] could not clear auth state:", error.message);
140|       }
141|       qrRaw = null;
142|       qrDataUri = null;
143|       qrGeneratedAt = null;
144|       me = null;
145|       reconnectAttempts = 0;
146|       scheduleStart(1500);
147|     } else if (replaced) {
148|       console.warn("[baileys] SESSION CONFLICT: another Baileys instance is logged in.");
149|       connectionState = "conflicted";
150|       lastError = "Sessão em uso em outro servidor. Desconecte a outra instância ou faça logout e escaneie o QR novamente.";
151|       me = null;
152|     } else {
153|       reconnectAttempts += 1;
154|       const delay = Math.min(MAX_BACKOFF_MS, 3000 * (2 ** Math.min(reconnectAttempts - 1, 5)));
155|       console.log(`[baileys] reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})`);
156|       scheduleStart(delay);
157|     }
158|   });
159| 
160|   currentSock.ev.on("messages.upsert", async ({ messages, type }) => {
161|     if (type !== "notify") return;
162|     for (const msg of messages) {
163|       try {
164|         if (!msg.message || msg.key?.fromMe) continue;
165|         const remote = msg.key?.remoteJid || "";
166|         if (remote.endsWith("@g.us") || remote.endsWith("@broadcast") || remote === "status@broadcast") continue;
167| 
168|         const { phone, remoteJid, phoneJid, isLid } = resolvePhoneAndJid(msg);
169|         if (!phone) continue;
170|         jidRouteCache.set(phone, remoteJid);
171|         if (phoneJid) jidRouteCache.set(jidToPhone(phoneJid), remoteJid);
172| 
173|         const m = msg.message;
174|         let text = "";
175|         let audioBase64 = null;
176|         let audioMime = null;
177|         let imageBase64 = null;
178|         let imageMime = null;
179|         let imageCaption = null;
180|         if (m.conversation) text = m.conversation;
181|         else if (m.extendedTextMessage?.text) text = m.extendedTextMessage.text;
182|         else if (m.imageMessage) {
183|           imageCaption = m.imageMessage.caption || null;
184|           text = imageCaption || "[Imagem recebida]";
185|           try {
186|             const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger });
187|             imageBase64 = Buffer.from(buffer).toString("base64");
188|             imageMime = m.imageMessage.mimetype || "image/jpeg";
189|           } catch (error) {
190|             console.warn("[baileys] image download failed:", error.message);
191|           }
192|         } else if (m.audioMessage) {
193|           try {
194|             const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger });
195|             audioBase64 = Buffer.from(buffer).toString("base64");
196|             audioMime = m.audioMessage.mimetype || "audio/ogg; codecs=opus";
197|             text = "[Áudio recebido]";
198|           } catch (error) {
199|             console.warn("[baileys] audio download failed:", error.message);
200|             text = "[Áudio recebido - falha ao baixar]";
201|           }
202|         } else if (m.documentMessage) {
203|           const docMime = m.documentMessage.mimetype || "";
204|           if (docMime.startsWith("image/")) {
205|             try {
206|               const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger });
207|               imageBase64 = Buffer.from(buffer).toString("base64");
208|               imageMime = docMime;
209|               imageCaption = m.documentMessage.caption || m.documentMessage.fileName || null;
210|               text = imageCaption || "[Documento-imagem recebido]";
211|             } catch (_) {
212|               text = "[Documento recebido]";
213|             }
214|           } else {
215|             text = `[Documento: ${m.documentMessage.fileName || "arquivo"}]`;
216|           }
217|         } else if (m.videoMessage) text = "[Vídeo recebido]";
218|         else if (m.stickerMessage) text = "[Sticker]";
219|         else continue;
220| 
221|         const payload = {
222|           token: INTERNAL_TOKEN,
223|           phone,
224|           jid: remoteJid,
225|           phone_jid: phoneJid,
226|           is_lid: isLid,
227|           name: msg.pushName || phone,
228|           text,
229|           audio_base64: audioBase64,
230|           audio_mime: audioMime,
231|           image_base64: imageBase64,
232|           image_mime: imageMime,
233|           image_caption: imageCaption,
234|           message_id: msg.key.id,
235|           timestamp: msg.messageTimestamp,
236|         };
237|         await axios.post(BACKEND_WEBHOOK, payload, { timeout: 20000, maxBodyLength: 50 * 1024 * 1024 });
238|       } catch (error) {
239|         console.warn("[baileys] message handling/forwarding failed:", error.message);
240|       }
241|     }
242|   });
243| 
244|   // Request a pairing code only when configured and not already registered.
245|   if (PAIRING_PHONE && !auth.state.creds.registered) {
246|     try {
247|       const code = await currentSock.requestPairingCode(PAIRING_PHONE);
248|       console.log("[baileys] PAIRING CODE:", code);
249|     } catch (error) {
250|       console.warn("[baileys] pairing code failed:", error.message);
251|     }
252|   }
253| }
254| 
255| const app = express();
256| app.use(express.json({ limit: "4mb" }));
257| app.use((req, res, next) => {
258|   res.header("Access-Control-Allow-Origin", process.env.CORS_ORIGIN || "*");
259|   res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
260|   res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, x-internal-token, apikey, x-client-info");
261|   res.header("Access-Control-Max-Age", "86400");
262|   if (req.method === "OPTIONS") return res.sendStatus(204);
263|   next();
264| });
265| 
266| function extractToken(req) {
267|   const headerToken = req.header("x-internal-token");
268|   if (headerToken) return headerToken;
269|   const bearer = (req.header("authorization") || "").match(/^Bearer\s+(.+)$/i);
270|   if (bearer) return bearer[1].trim();
271|   return typeof req.query?.token === "string" ? req.query.token : "";
272| }
273| 
274| function authMiddleware(req, res, next) {
275|   if (extractToken(req) !== INTERNAL_TOKEN) return res.status(401).json({ ok: false, error: "unauthorized" });
276|   next();
277| }
278| 
279| async function stopSocket({ logout = false } = {}) {
280|   if (reconnectTimer) clearTimeout(reconnectTimer);
281|   reconnectTimer = null;
282|   const oldSock = sock;
283|   sock = null;
284|   if (oldSock) {
285|     try {
286|       if (logout) await oldSock.logout();
287|       else await oldSock.end();
288|     } catch (_) {}
289|   }
290| }
291| 
292| async function resetLocalState() {
293|   qrRaw = null;
294|   qrDataUri = null;
295|   qrGeneratedAt = null;
296|   connectionState = "close";
297|   lastError = null;
298|   me = null;
299|   reconnectAttempts = 0;
300|   jidRouteCache.clear();
301| }
302| 
303| async function forceNewSession(delay = 1000) {
304|   await stopSocket();
305|   await clearSupabaseAuthState();
306|   await resetLocalState();
307|   scheduleStart(delay);
308| }
309| 
310| const BAILEYS_PREFIX = "/api/whatsapp/baileys";
311| app.get("/", (_req, res) => res.json({ ok: true, service: "baileys", version: "1.0.0" }));
312| app.get("/health", (_req, res) => res.json({ ok: true, service: "baileys" }));
313| app.get(`${BAILEYS_PREFIX}/status`, authMiddleware, (_req, res) => {
314|   const age = qrGeneratedAt ? Date.now() - qrGeneratedAt : null;
315|   res.json({
316|     ok: true,
317|     connected: connectionState === "open",
318|     state: connectionState,
319|     me: me ? { id: me.id, name: me.name } : null,
320|     has_qr: !!qrDataUri,
321|     qr_available: !!qrDataUri,
322|     qr_expires_in_s: age !== null ? Math.max(0, 60 - Math.round(age / 1000)) : null,
323|     last_error: lastError,
324|   });
325| });
326| app.get(`${BAILEYS_PREFIX}/qr`, authMiddleware, (_req, res) => {
327|   const age = qrGeneratedAt ? Date.now() - qrGeneratedAt : null;
328|   res.json({
329|     ok: true,
330|     connected: connectionState === "open",
331|     state: connectionState,
332|     qr: qrDataUri,
333|     qr_raw: qrRaw,
334|     qr_age_s: age !== null ? Math.round(age / 1000) : null,
335|     qr_expires_in_s: age !== null ? Math.max(0, 60 - Math.round(age / 1000)) : null,
336|   });
337| });
338| 
339| app.post(`${BAILEYS_PREFIX}/reconnect`, authMiddleware, async (_req, res) => {
340|   try {
341|     await forceNewSession(1000);
342|     res.json({ ok: true, message: "Sessão removida do Supabase. Um novo QR aparecerá em instantes." });
343|   } catch (error) {
344|     res.status(500).json({ ok: false, error: error.message });
345|   }
346| });
347| app.post(`${BAILEYS_PREFIX}/refresh`, authMiddleware, async (_req, res) => {
348|   try {
349|     await stopSocket();
350|     await resetLocalState();
351|     scheduleStart(500);
352|     res.json({ ok: true, message: "Conexão reiniciada. Se necessário, um novo QR aparecerá." });
353|   } catch (error) {
354|     res.status(500).json({ ok: false, error: error.message });
355|   }
356| });
357| app.post(`${BAILEYS_PREFIX}/logout`, authMiddleware, async (_req, res) => {
358|   try {
359|     await stopSocket({ logout: true });
360|     await clearSupabaseAuthState();
361|     await resetLocalState();
362|     scheduleStart(1500);
363|     res.json({ ok: true });
364|   } catch (error) {
365|     res.status(500).json({ ok: false, error: error.message });
366|   }
367| });
368| app.post("/restart", authMiddleware, async (_req, res) => {
369|   try {
370|     await forceNewSession(1000);
371|     res.json({ ok: true, message: "Sessão removida do Supabase. Um novo QR aparecerá em instantes." });
372|   } catch (error) {
373|     res.status(500).json({ ok: false, error: error.message });
374|   }
375| });
376| 
377| function resolveSendJid({ jid, phone }) {
378|   if (jid && typeof jid === "string" && jid.includes("@")) return jid;
379|   const digits = String(phone || "").replace(/\D/g, "");
380|   if (!digits) return null;
381|   return jidRouteCache.get(digits) || `${digits}@s.whatsapp.net`;
382| }
383| 
384| app.post("/send-text", authMiddleware, async (req, res) => {
385|   if (!sock || connectionState !== "open") return res.status(503).json({ ok: false, error: "not-connected", state: connectionState });
386|   const { phone, text, jid: explicitJid } = req.body || {};
387|   if ((!phone && !explicitJid) || !text) return res.status(400).json({ ok: false, error: "phone|jid and text required" });
388|   try {
389|     const jid = resolveSendJid({ jid: explicitJid, phone });
390|     if (!jid) return res.status(400).json({ ok: false, error: "could not resolve target jid" });
391|     const result = await sock.sendMessage(jid, { text });
392|     res.json({ ok: true, message_id: result?.key?.id, jid });
393|   } catch (error) {
394|     console.error("[baileys] send error", error);
395|     res.status(500).json({ ok: false, error: error.message });
396|   }
397| });
398| app.post("/send-audio", authMiddleware, async (req, res) => {
399|   if (!sock || connectionState !== "open") return res.status(503).json({ ok: false, error: "not-connected", state: connectionState });
400|   const { phone, audio_base64: audioBase64, mime, jid: explicitJid } = req.body || {};
401|   if ((!phone && !explicitJid) || !audioBase64) return res.status(400).json({ ok: false, error: "phone|jid and audio_base64 required" });
402|   try {
403|     const jid = resolveSendJid({ jid: explicitJid, phone });
404|     if (!jid) return res.status(400).json({ ok: false, error: "could not resolve target jid" });
405|     const result = await sock.sendMessage(jid, {
406|       audio: Buffer.from(audioBase64, "base64"),
407|       mimetype: mime || "audio/mp4",
408|       ptt: true,
409|     });
410|     res.json({ ok: true, message_id: result?.key?.id, jid });
411|   } catch (error) {
412|     console.error("[baileys] send-audio error", error);
413|     res.status(500).json({ ok: false, error: error.message });
414|   }
415| });
416| app.post("/logout", authMiddleware, async (_req, res) => {
417|   try {
418|     await stopSocket({ logout: true });
419|     await clearSupabaseAuthState();
420|     await resetLocalState();
421|     scheduleStart(1500);
422|     res.json({ ok: true });
423|   } catch (error) {
424|     res.status(500).json({ ok: false, error: error.message });
425|   }
426| });
427| 
428| app.listen(PORT, "0.0.0.0", () => {
429|   console.log(`[baileys] HTTP API listening on :${PORT}`);
430|   startSock().catch((error) => {
431|     console.error("[baileys] start failed:", error);
432|     scheduleStart(5000);
433|   });
434| });
435| 
436| process.on("uncaughtException", (error) => console.error("uncaught:", error));
437| process.on("unhandledRejection", (error) => console.error("unhandled:", error));
438| 