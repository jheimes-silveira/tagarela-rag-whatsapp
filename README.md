<p align="center">
  <img src="assets/logo.png" alt="Logotipo do Tagarela: balão de conversa verde-água com três pontos e a palavra tagarela" width="520">
</p>

# Tagarela RAG WhatsApp

![Node.js](https://img.shields.io/badge/Node.js-runtime-339933)
![Fastify](https://img.shields.io/badge/Fastify-5-000000)
![Licença](https://img.shields.io/badge/licen%C3%A7a-MIT-blue)
![Testes](https://img.shields.io/badge/testes-Vitest-6E9F18)

<p align="center">
  <img src="assets/fluxo-conversa.gif" alt="Fluxo animado da conversa: cumprimento e menu, pergunta direta, busca RAG na base fictícia, resposta fundamentada, abstenção honesta sem cobertura e transferência para atendente" width="640">
</p>

Assistente de WhatsApp **didático e open-source**: conversa pelo canal Evolution,
responde **somente a partir de uma base fictícia** (RAG com pgvector), usa IA
plugável por configuração (OpenRouter → Groq) e aceita um enriquecimento
**opcional** via MCP, desligado por padrão. Nenhum dado comercial, telefone ou
segredo real entra neste repositório — tudo é fictício e pensado para fork,
estudo e demonstração (desenvolvedores, estudantes e avaliadores técnicos).

## Instalação

Pré-requisitos: Node.js atual + npm, Docker, uma conta Supabase (plano gratuito
serve), um WhatsApp **de teste** e — recomendadas, nunca pagas obrigatórias —
chaves gratuitas de OpenRouter e/ou Groq. Sem chave válida de IA a demonstração
continua: responde com o trecho pertinente ou com a abstenção honesta.

```bash
# 1. Fork/clone e dependências
git clone <url-do-seu-fork>
cd tagarela-rag-whatsapp
npm install

# 2. Configure o ambiente local a partir do modelo (só nomes/placeholders nele)
cp .env.example .env        # no PowerShell: Copy-Item .env.example .env
```

No `.env` **local** (nunca versionado — ver [Segurança e higiene](#segurança-e-higiene)),
preencha no mínimo:

- `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY` (a chave `service_role` do seu
  projeto Supabase, somente neste arquivo local);
- `EVOLUTION_API_KEY` com um valor local de sua escolha — é a mesma chave que o
  compose injeta na Evolution e que o bot usará para falar com ela;
- `OPENROUTER_API_KEY` e/ou `GROQ_API_KEY` (chaves gratuitas dos provedores);
- `ATENDIMENTO_ATIVO=true` apenas durante a sessão de teste com o número de
  teste, e `WEBHOOK_SECRET=` vazio em desenvolvimento local (se definir um
  valor, a Evolution deve enviar o header `x-webhook-secret` igual a ele).

```bash
# 3. Canal WhatsApp local (Evolution API em 127.0.0.1:8080)
docker compose up -d
```

No portal da Evolution (`http://localhost:8080/manager`), crie a instância
`tagarela-teste` (o valor de `EVOLUTION_INSTANCE`), conecte escaneando o QR
Code com o **número de teste** e aguarde o status conectado. Aponte o webhook
da instância para o bot: evento `messages.upsert` →
`http://host.docker.internal:3000/webhook/whatsapp` (ajuste a porta se mudar
`PORT`), com o header `x-webhook-secret` somente se `WEBHOOK_SECRET` estiver
definido no `.env`.

4. **Supabase:** abra o SQL Editor do seu projeto, cole o conteúdo de
   `db/migrations/001_inicial.sql` e execute (Run). Confira as tabelas
   `documents`, `chat_history`, `bot_conversations`, `handoffs` e
   `processed_events`. Não há runner local na v1: a migration é manual e
   idempotente.
5. **Ingestão da base fictícia** (embedding local; na 1ª vez, download do
   modelo para o cache em `./.cache`):

   ```bash
   npm run ingest
   # esperado: ingestao_concluida inseridos=<N> falhas=0 duplicados=0
   ```

   Reexecutar é seguro: trechos já presentes são pulados como duplicados.
6. **Suba o bot e confira a saúde:**

   ```bash
   npm start
   curl http://127.0.0.1:3000/health
   # esperado: {"status":"ok"}
   ```

   No PowerShell, o equivalente é `Invoke-RestMethod http://127.0.0.1:3000/health`.

Converse com o número de teste conectado (roteiro completo, payloads e
respostas esperadas turno a turno em [`runbook.md`](./runbook.md)) e rode a
suíte quando quiser:

```bash
npm test   # Vitest; usa Postgres+pgvector efêmero local (PGlite), sem Docker/Supabase real
```

## Como funciona

1. A Evolution entrega `POST /webhook/whatsapp`; o Fastify valida segredo
   opcional, estrutura, instância esperada, `fromMe`, grupo (ignorado por
   padrão), texto e identificador — e faz o claim anti-replay em
   `processed_events` **antes** de processar (replay ⇒ ignorado).
2. O `conversationService` decide em ordem: conversa já `transferida` ⇒
   silêncio; cumprimento na abertura ⇒ saudação + menu (que **nunca bloqueia**
   a pergunta seguinte); pedido explícito de atendente ⇒ handoff registrado e
   confirmação; demais textos ⇒ busca RAG.
3. A busca vetoriza a pergunta com embeddings **locais** (384 dims) e consulta
   `match_documents` no pgvector. Sem cobertura, responde a abstenção honesta
   **sem chamar a IA**. Com cobertura, o `iaService` chama OpenRouter e, em
   falha, Groq (reserva silenciosa) — a saída só é aceita se estiver verbatim
   num trecho; falhando os dois, degrada para o trecho pertinente.
4. A memória mantém a conversa (`bot_conversations`) e o histórico recente
   (`chat_history`, janela `BOT_HISTORY_LIMIT`, default 15; corte de sessão
   lógica em `BOT_SESSION_TIMEOUT_MS`, default 24h) — sem repetir a saudação.
5. O MCP opcional, quando ligado e com uma tool demo declarada pelo operador,
   entra como contexto secundário delimitado, subordinado aos trechos: nunca
   sobrescreve a base e, se falhar, o fluxo básico segue idêntico.

```text
WhatsApp (número de teste)
  ↕ QR Code / envio
Evolution API (Docker, 127.0.0.1:8080)
  │ POST /webhook/whatsapp        GET /health
  ▼                               ▲
Fastify (src/server.js) ──────────┘
  │ claim anti-replay (processed_events)
  ▼
conversationService ──► memoryService ──► Supabase: bot_conversations, chat_history
  ├─► knowledgeService ─► embeddings locais (384) ─► pgvector match_documents ─► documents
  ├─► iaService: OpenRouter ─► Groq ─► (fallback: trecho | abstenção honesta)
  ├─► handoffService ─► handoffs (pendente) + status transferida
  └─► mcpClient (opcional/desligado) ─► servidor MCP externo do operador
  ▼
evolutionClient.sendMessage ──► WhatsApp
```

## Stack

| Camada | Tecnologia neste repo |
|---|---|
| Runtime/API | Node.js (módulos ESM) + Fastify 5 (`src/server.js`, rotas `POST /webhook/whatsapp` e `GET /health`) |
| Canal | Evolution API `v2.1.1` em Docker local (`docker-compose.yml`, `127.0.0.1:8080`) |
| Banco/memória | Supabase (Postgres + pgvector): `documents`, `chat_history`, `bot_conversations`, `handoffs`, `processed_events`; migration em `db/migrations/001_inicial.sql` |
| Embeddings | Locais (`@huggingface/transformers`, `Xenova/paraphrase-multilingual-MiniLM-L12-v2`, 384 dims, cache em `./.cache`) — nenhuma API paga de embeddings |
| IA da conversa | OpenRouter (principal, default `openrouter/free`) → Groq (reserva, default `llama-3.3-70b-versatile`), via SDK compatível; grounding verbatim contra os trechos |
| MCP opcional | Cliente JSON-RPC `2024-11-05` (HTTP streamable ou stdio), desligado por padrão (`src/services/mcpClient.js`) |
| Testes | Vitest 5 + PGlite (Postgres+pgvector efêmero) |

Scripts (`package.json`): `npm start` (bot), `npm run ingest` (ingere
`db/knowledge/*.md`), `npm run mcp:smoke` (smoke do cliente MCP), `npm test`.

## Trocar o modelo de IA (só env)

A cadeia é fixa no código — OpenRouter primeiro, Groq reserva, timeouts de
25s/20s e temperatura 0,1 — mas **modelo, base URL e chave de cada provedor
são configuração**. Alterou o `.env` com o processo no ar? Reinicie com
`npm start`: o serviço é montado no boot.

| Perfil | `OPENROUTER_MODEL` | `GROQ_MODEL` | Observação |
|---|---|---|---|
| Padrão do repo (custo zero inicial) | `openrouter/free` | `llama-3.3-70b-versatile` | Defaults de `.env.example`/código; confirme catálogo e limites atuais no provedor |
| Econômica no principal | um modelo `:free` ou de linha leve do catálogo OpenRouter no dia* | manter a reserva atual | Troque só a string; principal falhou ⇒ reserva responde no mesmo turno |
| Reserva rápida/barata | manter o principal atual | um modelo leve/rápido do catálogo Groq no dia* | Mesma troca, sem tocar em código |
| Sem chave válida | — | — | A conversa não quebra: responde com o trecho (degradação) ou a abstenção honesta, com warn no log |

\* Modelos gratuitos são renomeados e limitados pelos provedores sem aviso:
antes de fixar um ID, confira o catálogo oficial do provedor na data do uso.
Este documento não promete preço nem disponibilidade.

## MCP opcional: ligar e desligar

Desligado por padrão: com `MCP_TRANSPORT`, `MCP_URL`, `MCP_COMMAND` e
`MCP_DEMO_TOOL` vazios, nenhum cliente é injetado e o fluxo básico é idêntico.

Para ligar, escolha **um** transporte no `.env` local e reinicie o bot:

```bash
# HTTP streamable (autenticação opcional do seu servidor)
MCP_TRANSPORT=http
MCP_URL=http://localhost:<porta-do-servidor-mcp>/mcp
MCP_TOKEN=

# — ou — stdio (comando separado por espaços, sem shell e sem aspas)
# MCP_TRANSPORT=stdio
# MCP_COMMAND=node caminho/do-servidor-mcp.mjs

# Opcional: tool read-only de demonstração chamada durante a conversa
MCP_DEMO_TOOL=
```

Depois, `npm run mcp:smoke` lista as tools do servidor (e só chama a demo se
`MCP_DEMO_TOOL` estiver definido). Para **desligar**, esvazie
`MCP_TRANSPORT`/`MCP_URL`/`MCP_COMMAND`/`MCP_DEMO_TOOL` e reinicie. Servidor
fora do ar ou com erro ⇒ warn mascarado `mcp_indisponivel` no log e conversa
normal; o contexto MCP nunca sustenta afirmação sem trecho correspondente.

## Estrutura

```text
tagarela-rag-whatsapp/
  src/
    server.js                    # Fastify: webhook + /health + composição (composition root)
    evolutionClient.js           # canal: envio, presença e sessão da Evolution
    embeddings.js                # embeddings locais query/passage (384 dims)
    supabaseClient.js            # cliente Supabase (service role, só local)
    logger.js                    # logs JSON estruturados + máscaras
    services/
      conversationService.js     # orquestração: menu não-bloqueante, RAG, handoff
      knowledgeService.js        # busca por similaridade (match_documents)
      iaService.js               # OpenRouter → Groq, grounding verbatim, degradação
      memoryService.js           # bot_conversations + chat_history
      handoffService.js          # registro da transferência (só pedido explícito)
      mcpClient.js               # cliente MCP opcional (HTTP/stdio, nunca lança)
  scripts/
    ingest.js                    # ingestão dedupada de db/knowledge/*.md
    mcp-smoke.js                 # smoke manual do MCP opcional
  db/
    migrations/001_inicial.sql   # tabelas + match_documents (aplicar no SQL Editor)
    knowledge/*.md               # base fictícia (Loja Demo Fictícia — 100% inventada)
  assets/                        # logo.png + fluxo-conversa.gif (topo deste README)
  test/                          # suíte Vitest (fs/banco efêmero reais, stubs só nas bordas)
  runbook.md                     # roteiro ponta a ponta + troubleshooting
  LICENSE                        # MIT
```

## Segurança e higiene

- **Nunca versione o `.env`**: ele está no `.gitignore`; só nomes e
  placeholders vivem em `.env.example`. Se uma chave real vazar, revogue-a no
  provedor — trocar o arquivo depois não a recupera.
- Todo o conteúdo versionado é **fictício**: a base de conhecimento é a
  “Loja Demo Fictícia” (`db/knowledge/*.md`), sem telefone real, sem regra
  comercial de terceiros e sem preço/estoque inventados como se fossem reais.
- Use **somente número/instância de teste** para a demonstração. A chave
  `service_role` fica apenas no servidor local, jamais em documentação ou
  frontend. Os logs mascaram a sessão e registram só o tipo dos erros de
  provedor/MCP — nunca conteúdo da conversa nem segredos.

## Troubleshooting rápido

| Sintoma | Ação curta |
|---|---|
| Webhook `401` | `WEBHOOK_SECRET` definido e header `x-webhook-secret` divergente/ausente na Evolution |
| Bot não responde / QR não conecta | Instância desconectada no portal, webhook não apontando para `host.docker.internal:<PORT>`, ou `ATENDIMENTO_ATIVO` desligado (mudar a flag exige reiniciar) |
| Erro de banco nos logs | Migration não aplicada no SQL Editor, ou `SUPABASE_SERVICE_ROLE_KEY` incorreta no `.env` local |
| IA não responde como esperado | Modelo gratuito renomeado/limitado no provedor: confira o catálogo e ajuste `OPENROUTER_MODEL`/`GROQ_MODEL`, depois reinicie; sem chave válida, o esperado é a degradação para o trecho |
| Primeira ingestão muito lenta | Download único do modelo de embeddings para o cache (`TRANSFORMERS_CACHE`, default `./.cache`); confira disco/rede se falhar |
| Encerrar tudo | `Ctrl+C` no bot e `docker compose down` aqui (a sessão da Evolution persiste no volume nomeado) |

Roteiro completo, payloads, respostas esperadas e troubleshooting detalhado:
[`runbook.md`](./runbook.md).

## Licença

MIT — ver [`LICENSE`](./LICENSE). Projeto didático: sinta-se à vontade para
fazer fork, estudar o fluxo e adaptar a base fictícia para a sua demonstração.
