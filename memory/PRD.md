# DeusFiel – WhatsApp 24h na nuvem (correção)

## Problema original
"pelo amor de deus corrija esses repositório o QR Code na renova o dsboard so funciona com o computador ligado e via ngrok ... ele esta hospedado na render o QR Code funciona via baileys hospedado na railway corrija para não gastar muitos créditos". Depois: precisa funcionar com PC desligado (fcc-server), Supabase lotado, manual PDF, configurar direto, testar.

## Arquitetura (real)
- Painel: Render `deusfieloficial.onrender.com` (repo edhstore159-arch/deusfiel)
- Backend: Render `backend-gygy.onrender.com` (deusfiel/backend)
- WhatsApp Baileys: Railway project focused-wholeness, repo **edhstore159-arch/baileys-whatsapp** → `baileys-whatsapp-production-a91ccddd.up.railway.app`
- Railway project keniadstboard também faz deploy do repo deusfiel
- Supabase uzzbgjwpfxokagrvmdoa (lotado)

## Feito (2026-12-15)
- deusfiel: baileys-service/server.js estava corrompido (prefixos "N| "); corrigido
- Botões Reconectar/Desconectar eram simulados no api.js → agora reais; polling QR 5s; provider padrão baileys
- Backend: webhook responde na hora + processamento em segundo plano, dedup, fallback de IA (NVIDIA→Zen→OpenRouter→Emergent→Pollinations), ignora ngrok/localhost, timeout chat-ai 20s
- Edge functions: FCC ngrok ignorado → Nemotron NIM direto (precisa deploy no Supabase)
- baileys-whatsapp: sessão em disco/volume (AUTH_STORAGE=file padrão), limpeza do volume, webhook 4 tentativas, ping backend 10 min, navegador macOS Chrome, **pairing code desligado por padrão (BAILEYS_PAIRING_PHONE causava 401 e impedia o QR)**, status com diagnóstico
- QR Code voltou a aparecer em produção (Railway) e via backend Render
- Chaves removidas de render.yaml/docs; arquivos de ngrok/agente local/backup removidos
- Manual PDF: /app/frontend/public/Manual-DeusFiel.pdf (+ COMO_CONFIGURAR_WHATSAPP_NUVEM.md no repo)

## Pendente
- P0: Render (painel e backend) não redeployou o código novo (painel ainda é o build antigo; backend uptime antigo) → precisa RENDER_API_KEY ou deploy manual
- P0: Usuário escanear o QR e testar resposta real
- P1: Trocar chaves expostas (NVIDIA, Emergent, OpenRouter, token legalflow-baileys-2026)
- P1: Supabase: delete from wa_auth_state; deploy edge functions multi-model-chat chat-ai
- P2: Unificar backend + Baileys num serviço; aviso quando WhatsApp desconectar

## Atualização 2026-12-15 (tarde)
- Teste ao vivo com nuvem: chat-ai, multi-model-chat (nemotron e claude-fcc), judge-ai, training-ai OK
- fcc-proxy (Site Builder): chaves OpenCode/Emergent/Gemini/FCC inválidas → adicionada reserva Nemotron NIM (precisa deploy Supabase)
- transcribe-audio: GEMINI_API_KEY inválida no Supabase (áudio WhatsApp não transcreve)
- Backend: Baileys interno só com ENABLE_INTERNAL_BAILEYS=true; BAILEYS_URL padrão Railway; rota /refresh
- Dockerfile → backend Node; Railway keniadstboard build OK mas domínio deusfiel-production.up.railway.app responde 502 (provável porta do domínio; precisa ver logs/config na Railway)

## Preview Emergent (2026-12-15)
- /app/frontend "start" agora serve o build do painel DeusFiel (deusfiel-preview/server.mjs + dist), ligado ao backend Render e Supabase reais. CRA original: "start:cra".
- Rebuild: em /tmp/deusfiel (ou clone do repo) `npx vite build` com VITE_* e copiar dist para /app/frontend/deusfiel-preview/dist
- Login usa contas reais do Supabase (usuário entra com a própria conta)
