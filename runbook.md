# Runbook — Tagarela RAG WhatsApp (roteiro de teste ponta a ponta)

Guia operacional para subir a demonstração do clone limpo, conversar com ela e
diagnosticar as falhas comuns. Complementa o [`README.md`](./README.md);
comandos a partir da raiz do repo (`tagarela-rag-whatsapp/`).

> ⚠️ **Fronteira obrigatória:** use **somente número e instância de teste**.
> Todo o conteúdo deste projeto é **fictício** (Loja Demo Fictícia em
> `db/knowledge/*.md`): nenhum telefone real, segredo ou regra comercial é
> versionado. **Nunca commite o `.env`** (está no `.gitignore`) nem cole
> valores reais em documentação, logs ou evidências — só nomes de variáveis.

## Assets visuais — o que o logo e o GIF mostram

Decisão de execução registrada aqui (a suíte verifica posição e higiene, não o
desenho — CT-013/CT-015 em `test/migration.test.js`):

- **`assets/logo.png`** — balão de conversa verde-água com três pontos (a
  “tagarelice”) e o wordmark `tagarela` + `RAG · WHATSAPP`, em fundo
  transparente, gerado por script de desenho (Pillow).
- **`assets/fluxo-conversa.gif`** — storyboard animado de **9 frames**
  (fundo claro, bolhas de conversa, legenda numerada em cada frame):

  | Frame | Conteúdo | Legenda no GIF |
  |---|---|---|
  | 1 | Pessoa de teste envia “Olá!”; Tagarela responde a saudação de demonstração | Cumprimento — a conversa começa |
  | 2 | Cartão do menu: 1 Horários, 2 Perguntas frequentes, 3 Falar com atendente | Menu acolhedor — nunca bloqueia a pergunta |
  | 3 | Pergunta completa ignora o menu e vai direto à conversa | Pergunta direta — sem passar pelo menu |
  | 4 | Pipeline em 4 caixas: pergunta → embedding local (384 dims) → pgvector `match_documents` → trechos | RAG — busca trechos pertinentes na base fictícia |
  | 5 | Resposta com os horários do trecho, selo “OK / só da base / verbatim” | Resposta fundamentada — nada inventado |
  | 6 | Continuação “E aos sábados?” reaproveita a janela recente de memória | Continuidade — contexto recente, sem repetir o começo |
  | 7 | Pergunta por preço de produto demo: base não contém preço | Pergunta sem cobertura — preço não é inventado |
  | 8 | Abstenção honesta convidando a reformular ou pedir atendente | Abstenção honesta — reformular ou pedir atendente |
  | 9 | Pedido explícito de atendente → confirmação de transferência | Transferência — só com pedido explícito |

## 1. Pré-requisitos

| Item | Para quê | Observação |
|---|---|---|
| Node.js atual + npm | rodar o bot, a ingestão e os testes | comandos a partir da raiz do repo |
| Docker | Evolution API local (`docker-compose.yml`) | expõe somente `127.0.0.1:8080`; a sessão do número de teste persiste no volume `evolution_instances` |
| Supabase (Postgres + pgvector) | memória, histórico, busca de trechos, handoffs e claim anti-replay | migration manual em `db/migrations/001_inicial.sql` (§3) |
| WhatsApp de teste | número conectado na instância | nunca número de cliente real |
| OpenRouter e/ou Groq (opcionais) | IA da conversa com grounding | chaves de plano gratuito bastam; sem chave válida, degrada para trecho/abstenção (§8) |
| Servidor MCP (opcional) | enriquecimento externo | desligado por padrão; nenhum servidor acompanha o repo (§9) |

Variáveis do `.env` local (nomes apenas — valores só no seu arquivo local):

- Servidor: `PORT` (default 3000), `ATENDIMENTO_ATIVO` (default `false`),
  `WEBHOOK_SECRET` (opcional; vazio = sem exigência em dev local)
- Canal: `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE`,
  `EVOLUTION_TIMEOUT_MS`
- IA: `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL`, `OPENROUTER_MODEL`,
  `GROQ_API_KEY`, `GROQ_BASE_URL`, `GROQ_MODEL`
- Banco/embeddings: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
  `TRANSFORMERS_CACHE`
- Conversa: `BOT_HISTORY_LIMIT`, `BOT_SESSION_TIMEOUT_MS`,
  `BOT_RESPOND_IN_GROUPS`
- MCP opcional: `MCP_TRANSPORT`, `MCP_URL`, `MCP_COMMAND`, `MCP_TOKEN`,
  `MCP_TIMEOUT_MS`, `MCP_DEMO_TOOL`
- Testes: `TEST_DATABASE_URL` (opcional; vazio = PGlite efêmero)

## 2. Preparação

```bash
npm install
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
```

Preencha o `.env` local (modelo em [`.env.example`](./.env.example)):

1. `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` do seu projeto Supabase
   (Settings → API; a chave é `service_role`, somente no servidor local).
2. `EVOLUTION_API_KEY` com um valor local de sua escolha — o compose usa esse
   mesmo valor (`AUTHENTICATION_API_KEY`) e o bot o apresenta à Evolution.
3. `OPENROUTER_API_KEY` e/ou `GROQ_API_KEY` gratuitas, se quiser a resposta de
   IA (o fluxo continua sem elas; ver §8).
4. `ATENDIMENTO_ATIVO=true` **somente** durante a conversa de teste. O valor é
   capturado quando o handler é criado: alternar a flag exige **reiniciar**
   `npm start` para valer. `WEBHOOK_SECRET` vazio em dev local; se defini-lo,
   a Evolution precisa enviar o header `x-webhook-secret` com o mesmo valor.

## 3. Supabase: aplicar a migration e conferir

Não há runner local na v1 — execução manual:

1. No projeto Supabase, abra o **SQL Editor**, cole todo o conteúdo de
   `db/migrations/001_inicial.sql` e execute (Run).
2. Confira as tabelas `documents`, `chat_history`, `bot_conversations`,
   `handoffs` e `processed_events` (Table Editor) e a função
   `match_documents`. A migration é idempotente: reexecutar não duplica
   estrutura. Sem ela, o bot sobe mas grava/falha nas operações de banco.
3. O contrato é `vector(384)`: não troque o modelo de embeddings sem migrar a
   coluna — vetor com outra dimensão é rejeitado pelo pgvector.

## 4. Evolution: subir, conectar o QR e apontar o webhook

```bash
docker compose up -d        # Evolution em http://localhost:8080 (127.0.0.1:8080)
```

1. Abra `http://localhost:8080/manager` e entre com a API key global local
   (o `EVOLUTION_API_KEY` do seu `.env`).
2. Crie a instância com o nome de `EVOLUTION_INSTANCE` (`tagarela-teste`) e
   conecte escaneando o QR Code com o **número de teste**. Aguarde o status
   conectado antes de continuar.
3. Configure o webhook da instância:
   - evento `messages.upsert`;
   - URL `http://host.docker.internal:3000/webhook/whatsapp` (a partir do
     contêiner, o host local; ajuste se `PORT` mudar);
   - header `x-webhook-secret: <WEBHOOK_SECRET>` **somente se** você definiu
     `WEBHOOK_SECRET` no `.env`.

Se trocar `EVOLUTION_API_KEY` depois de subir o contêiner, recrie-o com
`docker compose up -d --force-recreate` para a chave nova valer nos dois lados.

## 5. Ingestão da base fictícia

```bash
npm run ingest
# ingestao_concluida inseridos=<N> falhas=0 duplicados=0
```

- Sem argumentos, ingere todos os `db/knowledge/*.md`, bloco por linha em
  branco = 1 trecho; a primeira execução baixa o modelo de embeddings para o
  cache (`TRANSFORMERS_CACHE`, default `./.cache`, gitignorado) — pode levar
  minutos, uma única vez por máquina/cache.
- Reexecução é segura: trecho já presente (mesmo `content`) é pulado como
  `duplicados=<M>`. **Substituição de corpus:** a ingestão nunca apaga — para
  trocar os trechos, remova antes os registros antigos de `documents` no
  Supabase e só então reingira o arquivo completo.
- `falhas > 0` reprova a preparação: corrija a causa (banco, rede do cache,
  migration) e repita. Confira no Table Editor que `documents` tem linhas com
  `embedding` preenchido.

## 6. Subir o bot e conferir a saúde

```bash
npm start                   # Fastify em http://127.0.0.1:3000 (PORT)
curl http://127.0.0.1:3000/health
# {"status":"ok"} — no PowerShell: Invoke-RestMethod http://127.0.0.1:3000/health
```

No log de boot, `servidor_iniciado` confirma a porta; `sessao_canal_indisponivel`
com `level=warn` significa que a instância não estava conectada na checagem —
conecte o QR (§4) e, se quiser a limpeza do aviso, reinicie o bot.

## 7. Payload de exemplo e respostas do webhook

Formato aceito por `POST /webhook/whatsapp` (payload da Evolution, com dados
100% fictícios/placeholder — o handler não usa `messageTimestamp`):

```json
{
  "event": "messages.upsert",
  "instance": "tagarela-teste",
  "data": {
    "key": {
      "remoteJid": "<numero-de-teste>@s.whatsapp.net",
      "fromMe": false,
      "id": "<identificador-unico-do-evento>"
    },
    "pushName": "Pessoa Teste",
    "message": { "conversation": "Olá, quero atendimento" },
    "messageTimestamp": 0
  }
}
```

Respostas do handler:

| Situação | HTTP / corpo |
|---|---|
| Processado | `200 { "received": true }` |
| Ignorado (log `evento_ignorado` com o `motivo`) | `200 { "ignored": true, "reason": "<motivo>" }` — motivos: `evento_nao_suportado`, `instancia_divergente`, `from_me`, `grupo`, `sem_texto`, `sem_identificador`, `atendimento_inativo`, `duplicado` (replay do mesmo `id`) e, vindos da conversa, `transferida`/`evento_invalido` |
| Payload sem estrutura válida | `400 { "error": "payload_invalido" }` (log `webhook_payload_invalido`) |
| `WEBHOOK_SECRET` definido e header `x-webhook-secret` ausente/divergente | `401 { "error": "nao_autorizado" }` (log `webhook_segredo_invalido`) |
| Falha de infraestrutura (claim/banco) | `500 { "error": "internal_error" }` — o evento **não** foi consumido; o canal pode reentregar |

Grupos (`@g.us`) são ignorados por padrão (`BOT_RESPOND_IN_GROUPS=false`);
mensagens do próprio número (`fromMe`), sem texto ou de outra instância nunca
viram resposta.

## 8. Roteiro de conversa — respostas esperadas turno a turno

Envie do WhatsApp de teste para o número conectado, nesta ordem:

| # | Você envia | Resposta esperada |
|---|---|---|
| 1 | `Olá` | `Olá! Bem-vindo(a) ao atendimento de demonstração.` + menu `1 - Horários de atendimento`, `2 - Perguntas frequentes`, `3 - Falar com atendente` e o convite para responder com o número **ou** perguntar direto |
| 2 | `quais são os horários de atendimento?` | Somente o trecho da base fictícia sobre horários (segunda a sexta, 9h às 18h; sábado, 9h às 13h), sem repetir a saudação — o menu não bloqueia |
| 3 | `e aos sábados?` | Continuação com a janela recente de memória: sábado, 9h às 13h, sem repetir o começo da conversa |
| 4 | `qual é o preço do Produto Demo A?` | Abstenção honesta: `Não encontrei essa informação na base de demonstração. Pode reformular a pergunta? Se preferir, peça para falar com um atendente.` — **nenhum** preço inventado e nenhum silêncio |
| 5 | `quero falar com um atendente` | `Transferindo para um atendente. O atendimento humano continuará a partir daqui.` — antes, um registro `pendente` em `handoffs` e a conversa marcada `transferida` |
| 6 | qualquer mensagem seguinte | **Silêncio** do assistente nesta sessão (conversa transferida); o webhook responde `ignored` com motivo `transferida` |

Observações:

- A primeira mensagem já pode ser uma pergunta completa (passo 2 sem o passo
  1): ela é respondida direto, sem exigir o menu.
- Pedir humano **com negação** (“não quero atendente, só o horário”) **não**
  transfere: a dúvida é respondida normalmente.
- Para recomeçar uma sessão limpa, use outro remetente de teste ou apague as
  linhas da sessão em `bot_conversations`/`chat_history`/`handoffs` no
  Supabase (e não reutilize o mesmo `id` de evento em testes manuais via
  webhook: replay é ignorado como `duplicado`).
- Provedor principal fora do ar ou sem chave: a reserva (Groq) responde no
  mesmo turno (`ia_fallback` no log); sem nenhum provedor válido, a resposta
  é o trecho pertinente (`ia_degradada`, modelo `fallback_trecho`) — nunca
  silêncio. Forçar a falha do principal é cenário de suíte automatizada
  (stub HTTP), não do teste manual.

## 9. MCP opcional: ligar, testar e desligar

Desligado por padrão (`MCP_TRANSPORT`, `MCP_URL`, `MCP_COMMAND` e
`MCP_DEMO_TOOL` vazios): nenhum cliente é injetado e a conversa é a básica.

Para ligar (no `.env` local, depois **reiniciar** `npm start`):

```bash
# HTTP streamable — MCP_TOKEN somente se o seu servidor exigir Bearer
MCP_TRANSPORT=http
MCP_URL=http://localhost:<porta-do-servidor-mcp>/mcp
MCP_TOKEN=

# ou stdio — comando dividido por espaços, sem shell e sem aspas
# MCP_TRANSPORT=stdio
# MCP_COMMAND=node caminho/do-servidor-mcp.mjs
# MCP_TIMEOUT_MS=15000
# MCP_DEMO_TOOL=<nome-da-tool-read-only>   # opcional: chamada durante a conversa
```

```bash
npm run mcp:smoke   # lista as tools; chama a demo somente se MCP_DEMO_TOOL estiver definido
```

Comportamento esperado: sem `MCP_DEMO_TOOL`, a conversa **não** chama tool
alguma (o smoke só lista). Com a demo definida, o resultado entra ao lado dos
trechos como contexto delimitado **não-confiável**, subordinado à base: nunca
sobrescreve instrução nem sustenta afirmação sem trecho. Servidor indisponível
ou com erro ⇒ log `mcp_indisponivel` (só o tipo do erro) e conversa normal.
Para desligar: esvazie `MCP_TRANSPORT`/`MCP_URL`/`MCP_COMMAND`/`MCP_DEMO_TOOL`
e reinicie.

## 10. Checklist pós-teste (logs e banco)

Logs JSON estruturados no stdout do bot — conferir sem expor valores reais:

- [ ] `servidor_iniciado` com a porta esperada; `sessao_canal_indisponivel`
  ausente (ou explicado pelo QR ainda não conectado — §6)
- [ ] Nenhum `webhook_segredo_invalido` / `webhook_payload_invalido` nos
  turnos válidos; `evento_ignorado` somente com motivo esperado
- [ ] Turno com IA: resposta do principal; em falha simulada do principal,
  `ia_fallback` 1× (OpenRouter → Groq) no mesmo turno; sem provedor válido,
  `ia_degradada` com `fallback_trecho` — e a pessoa sempre respondeu
- [ ] `handoff_registrado` 1× no pedido explícito (motivo `pedido_explicito`),
  seguido do silêncio do assistente; com MCP ligado e falhando,
  `mcp_indisponivel` sem interromper a conversa
- [ ] Nenhum log com número completo, texto da conversa, corpo de erro de
  provedor ou chave (sessões sempre mascaradas)

Banco (Supabase, Table Editor):

- [ ] `bot_conversations`: sessão de teste `menu` → `ativa` → `transferida`
- [ ] `chat_history`: turnos `user`/`assistant` na ordem enviada
- [ ] `handoffs`: 1 registro `pendente` com resumo só de metadados
  (perfil/assunto/status/contagem — sem conteúdo nem número)
- [ ] `processed_events`: 1 claim por evento processado; `documents` com os
  trechos ingeridos e `embedding` preenchido

Suíte automatizada (não exige Docker nem Supabase real):

```bash
npm test   # Vitest + PGlite efêmero; TEST_DATABASE_URL vazio usa o banco local embutido
```

## 11. Troubleshooting

| Sintoma | Causa provável | Ação |
|---|---|---|
| Webhook responde `401` | `WEBHOOK_SECRET` definido no bot, mas o header `x-webhook-secret` da Evolution está ausente/divergente | Alinhe os dois valores (só no `.env` local e na configuração da instância); log `webhook_segredo_invalido` |
| QR não conecta / bot “não enxerga” a sessão | Instância desconectada no portal, ou chave divergente entre `.env` e contêiner | Reescaneie o QR com o número de teste e confira o status; se trocou `EVOLUTION_API_KEY`, `docker compose up -d --force-recreate` e reinicie o bot (log `sessao_canal_indisponivel`/`sessao_canal_erro`) |
| Bot sobe, mas nenhuma mensagem é processada | `ATENDIMENTO_ATIVO=false`, instância divergente, grupo ignorado, replay ou webhook em URL/porta errada | Ligue a flag **e reinicie**; confira `EVOLUTION_INSTANCE`, a URL `http://host.docker.internal:<PORT>/webhook/whatsapp` e o `motivo` de `evento_ignorado` no log |
| Erro de banco nos logs / conversa não grava | Migration não aplicada, ou chave que não é a `service_role` | Aplique `db/migrations/001_inicial.sql` no SQL Editor (§3) e confira `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY` no `.env` local |
| Pergunta coberta responde abstenção honesta | Corpus não ingerido ou trecho removido na troca de base | Rode `npm run ingest`, confira `documents` e o log `ingestao_concluida` (§5); sem trecho, a abstenção é o comportamento correto — não invente regra |
| Modelo gratuito parou de responder (renomeado/limitado) | Provedor mudou o catálogo/limites do ID configurado | Confira o catálogo oficial, ajuste `OPENROUTER_MODEL`/`GROQ_MODEL` (e base URL se aplicável) e reinicie; logs `ia_fallback`/`ia_degradada` mostram a perna usada |
| Ingestão lenta ou falhando na 1ª vez | Download do modelo de embeddings para o cache | Aguarde na primeira execução (cache em `TRANSFORMERS_CACHE`, default `./.cache`); sem rede/disco, corrija e repita — `falhas > 0` reprova a preparação |
| Porta em uso / `PORT` inválido | Outro processo na porta, ou valor fora de 0–65535 | Libere a porta ou ajuste `PORT` no `.env` e reinicie (o boot valida a porta antes de montar os serviços) |
| MCP “não funciona”, mas conversa segue normal | Esperado: sem transporte/tool demo configurados o cliente fica inativo; falhas viram `mcp_indisponivel` | Confira `MCP_*` no `.env`, reinicie e use `npm run mcp:smoke`; o núcleo nunca depende do MCP |

### Teardown

```bash
# encerra o bot: Ctrl+C no terminal do npm start (shutdown gracioso)
docker compose down         # para a Evolution; a sessão persiste no volume nomeado
# docker compose down -v    # somente se quiser apagar a sessão/QR do volume também
```

Ao alternar `ATENDIMENTO_ATIVO`, reinicie o bot para a flag valer de fato —
mudar o `.env` com o processo no ar não tem efeito.
