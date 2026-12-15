# Correção do DeusFiel: painel e WhatsApp funcionando 24h sem o computador

Correção do repositório `edhstore159-arch/deusfiel` para que o painel (Render) e o QR Code/WhatsApp (Baileys na Railway) funcionem na nuvem, sem ngrok e sem o computador ligado.
Os dados continuam no Supabase atual; nada é migrado para outra plataforma.

## Para quem é
O dono do escritório/negócio que usa o painel DeusFiel para atender clientes pelo WhatsApp com resposta automática por IA.

## O que será corrigido e entregue
- **Fim da dependência do ngrok**: todos os endereços que hoje apontam para o túnel `*.ngrok-free.dev` ou para `localhost` serão trocados pelos endereços fixos da Render e da Railway.
- **Painel falando direto com o WhatsApp da Railway**: hoje o painel procura o serviço do WhatsApp no backend da Render (`VITE_BAILEYS_URL` aponta para `backend-gygy.onrender.com`). Passa a apontar para o serviço Baileys na Railway.
- **QR Code aparecendo no painel**: tela Integrações → WhatsApp mostra o QR, o status (conectando / conectado / desconectado) e os botões Reconectar e Desconectar.
- **Mensagens recebidas chegando ao backend**: o serviço da Railway envia cada mensagem recebida para o backend na Render, com nova tentativa automática se o backend estiver "acordando" (a Render gratuita adormece após ~15 min sem uso).
- **Backend sempre acordado**: um aviso automático a cada 10 minutos mantém o backend da Render ativo, para a IA responder sem atraso.
- **Limpeza de chaves expostas**: o `render.yaml` hoje tem chaves de API escritas no arquivo (Nemotron, Emergent, Supabase, token interno do Baileys). Elas saem do repositório e passam a ficar só nas configurações da Render/Railway.
- **Remoção do que não é mais usado**: agente local, scripts de túnel e arquivos de backup que confundem o deploy (`render.yaml.backup`, `start.sh.backup`, etc.).
- **Guia curto em português** (um único arquivo) com as variáveis que devem estar em cada serviço e o passo a passo do primeiro QR Code.

## Fluxo de uso
1. O usuário abre o painel na Render (computador desligado em casa, acesso pelo celular ou outro PC).
2. Vai em Integrações → WhatsApp e clica em Reconectar.
3. O QR Code aparece em poucos segundos; ele escaneia em WhatsApp → Aparelhos conectados.
4. Status muda para Conectado; mensagens recebidas são respondidas pela IA.
5. Se o servidor da Railway reiniciar, o painel mostra Desconectado e um novo QR Code para escanear (conforme escolhido).

## Experiência visual
O visual atual do painel é mantido. Só a tela do WhatsApp recebe ajustes: status claro, QR grande e legível no celular, mensagens de erro em português quando o serviço não responder.

## Fases
**Fase 1 (MVP — feita agora)**
- Ler o repositório, corrigir os endereços, ligar painel → Railway e Railway → Render.
- Nova tentativa de envio do webhook e "manter acordado" do backend.
- Tirar chaves do repositório e remover agente local/ngrok.
- Enviar as correções para o GitHub (com sua aprovação antes do envio) e entregar o guia de variáveis.

**Fase 2**
- Sessão do WhatsApp salva no Supabase para não precisar escanear de novo após reinício.
- Aviso (no painel ou por e-mail) quando o WhatsApp desconectar.

**Fase 3**
- Unificar backend e WhatsApp num único serviço na Railway para reduzir custo e pontos de falha.
- Painel de histórico de conversas e métricas de atendimento.

## Premissas
- O acesso ao código será feito conectando sua conta do GitHub; as alterações só serão enviadas ao repositório depois da sua confirmação.
- A divisão atual é mantida: painel e backend na Render, Baileys na Railway, dados no Supabase.
- Após reinício do servidor da Railway, um novo QR Code será pedido (sem salvar sessão nesta fase).
- Não consigo alterar diretamente as configurações dentro da Render e da Railway; o guia dirá exatamente quais variáveis colar em cada uma. As chaves que estavam expostas no GitHub devem ser trocadas por novas nos respectivos sites (Supabase, Nemotron, Emergent).
- Para economizar créditos, nada é refeito do zero: apenas o necessário para funcionar na nuvem.
- A lógica de IA e as funções jurídicas existentes não serão alteradas.
