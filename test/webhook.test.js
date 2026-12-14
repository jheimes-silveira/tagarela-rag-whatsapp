import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import {
  buildServer,
  createWebhookHandler,
  gracefulShutdown,
  parsePort,
  startServer,
} from '../src/server.js';
import { CUMPRIMENTO_TEXT, createConversationService } from '../src/services/conversationService.js';
import { createHandoffService } from '../src/services/handoffService.js';
import { createIaService } from '../src/services/iaService.js';
import { createKnowledgeService } from '../src/services/knowledgeService.js';
import { createMemoryService } from '../src/services/memoryService.js';

// CT-006 (E2E) — INVARIANT: webhook com pergunta coberta envia só conteúdo
// sustentado pelo chunk, temperature 0.1, sem repetir saudação.
// CT-009 (INTEGRACAO) — INVARIANT: mensagem pós-transferência retorna
// ignored sem enviar resposta automática.
// OWNING_LAYER: e2e (CT-006) / route-integration (CT-009) — rota Fastify
// real via app.inject; fakes SÓ nas fronteiras (Supabase RPC/armazenamento,
// provedores LLM, envio Evolution). Serviços internos (conversation,
// knowledge, ia, memory, handoff) são os reais da T2–T4.

const SESSION_ID = '5511999998888';
const INSTANCE = 'tagarela-teste';
const CHUNK_HORARIO = {
  id: 7,
  content: 'Atendimento fictício de segunda a sábado, das 9h-18h.',
  similarity: 0.9,
};

// Supabase fake em memória nos moldes do SDK (mesmo desenho de
// conversation.test.js, estendido com processed_events e PK composta:
// insert duplicado devolve erro 23505 como o Postgres real).
function criarSupabaseFake(seed = {}) {
  const stores = {
    bot_conversations: [...(seed.bot_conversations ?? [])],
    chat_history: [...(seed.chat_history ?? [])],
    handoffs: [...(seed.handoffs ?? [])],
    processed_events: [...(seed.processed_events ?? [])],
  };
  let seq = 0;
  const stamp = () => new Date(Date.now() + (seq += 1)).toISOString();
  const nextId = (table) => Math.max(0, ...stores[table].map((r) => r.id ?? 0)) + 1;

  class Query {
    constructor(table) {
      this.table = table;
      this.mode = 'select';
      this.filters = [];
      this.orders = [];
      this.limitN = null;
      this.row = null;
      this.conflict = null;
    }
    select() { return this; }
    eq(col, val) { this.filters.push([col, val]); return this; }
    order(col, opts) { this.orders.push([col, opts?.ascending !== false]); return this; }
    limit(n) { this.limitN = n; return this; }
    insert(row) { this.mode = 'insert'; this.row = row; return this; }
    upsert(row, opts) { this.mode = 'upsert'; this.row = row; this.conflict = opts?.onConflict; return this; }
    rows() {
      let rows = stores[this.table].filter((r) => this.filters.every(([c, v]) => r[c] === v));
      rows = [...rows].sort((a, b) => {
        for (const [col, asc] of this.orders) {
          if (a[col] < b[col]) return asc ? -1 : 1;
          if (a[col] > b[col]) return asc ? 1 : -1;
        }
        return 0;
      });
      if (this.limitN != null) rows = rows.slice(0, this.limitN);
      return rows.map((r) => ({ ...r }));
    }
    write() {
      if (this.mode === 'insert') {
        if (this.table === 'processed_events') {
          const duplicado = stores.processed_events.some(
            (r) => r.source === this.row.source && r.external_event_id === this.row.external_event_id,
          );
          if (duplicado) {
            return { row: null, error: { code: '23505', message: 'duplicate key value' } };
          }
        }
        const row = { id: nextId(this.table), created_at: stamp(), ...this.row };
        stores[this.table].push(row);
        return { row, error: null };
      }
      const field = this.conflict ?? 'session_id';
      const existing = stores[this.table].find((r) => r[field] === this.row[field]);
      if (existing) {
        Object.assign(existing, this.row, { updated_at: stamp() });
        return { row: existing, error: null };
      }
      const row = { id: nextId(this.table), created_at: stamp(), ...this.row };
      stores[this.table].push(row);
      return { row, error: null };
    }
    execute() {
      if (this.mode !== 'select') {
        const { row, error } = this.write();
        return { data: row ? { ...row } : null, error };
      }
      return { data: this.rows(), error: null };
    }
    async single() {
      if (this.mode !== 'select') {
        const { row, error } = this.write();
        return error ? { data: null, error } : { data: { ...row }, error: null };
      }
      const rows = this.rows();
      return rows.length
        ? { data: rows[0], error: null }
        : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
    }
    async maybeSingle() {
      const rows = this.rows();
      return { data: rows[0] ?? null, error: null };
    }
    then(resolve, reject) {
      return Promise.resolve().then(() => this.execute()).then(resolve, reject);
    }
  }

  return { from: (table) => new Query(table), stores };
}

function criarLoggerFake() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

// Monta a rota real com o núcleo T2–T4 real e fakes só nas fronteiras:
// Supabase (armazenamento+RPC), provedores LLM (clients injetados na
// iaService real) e envio Evolution (sendMessage fake na conversation).
function montarCompleto({ seed, webhookSecret = '', atendimentoAtivo = true, respondInGroups = false } = {}) {
  const supa = criarSupabaseFake(seed);
  supa.rpc = vi.fn(async () => ({ data: [CHUNK_HORARIO], error: null }));
  const logger = criarLoggerFake();

  const embedQuery = vi.fn(async () => [0.1, 0.2, 0.3]);
  const knowledge = createKnowledgeService({ supabaseClient: supa, embedQuery, logger });

  const openRouterCreate = vi.fn(async () => ({
    choices: [{ message: { content: CHUNK_HORARIO.content } }],
  }));
  const groqCreate = vi.fn(async () => { throw new Error('reserva não deve ser chamada'); });
  const ia = createIaService({
    openRouterClient: { chat: { completions: { create: openRouterCreate } } },
    groqClient: { chat: { completions: { create: groqCreate } } },
    logger,
  });

  const memory = createMemoryService({ supabaseClient: supa, logger });
  const handoff = createHandoffService({ supabaseClient: supa, memory, logger });
  const envios = [];
  const sendMessage = vi.fn(async (sessionId, text) => { envios.push({ sessionId, text }); });
  const conversation = createConversationService({
    knowledge, ia, memory, handoff, sendMessage, logger,
  });
  const handleMessage = vi.fn((event) => conversation.handleIncomingMessage(event));

  const app = Fastify({ logger: false });
  app.post('/webhook/whatsapp', createWebhookHandler({
    handleMessage,
    supabaseClient: supa,
    webhookSecret,
    instance: INSTANCE,
    atendimentoAtivo,
    respondInGroups,
    logger,
  }));

  return { app, supa, logger, envios, sendMessage, handleMessage, openRouterCreate, groqCreate, embedQuery };
}

function montarPayload({ id = 'evt-1', conversation = 'quais são os horários?', remoteJid = `${SESSION_ID}@s.whatsapp.net`, fromMe = false, instance = INSTANCE, event = 'messages.upsert', pushName = 'Pessoa Teste' } = {}) {
  return {
    event,
    instance,
    data: {
      key: { remoteJid, fromMe, id },
      pushName,
      message: conversation === null ? {} : { conversation },
    },
  };
}

describe('webhook CT-006 — pergunta coberta grounded sem saudação (E2E)', () => {
  it('POST válido retorna received, envia o chunk (temperature 0.1) sem CUMPRIMENTO_TEXT e normaliza o evento da T4', async () => {
    const ctx = montarCompleto();
    try {
      const res = await ctx.app.inject({ method: 'POST', url: '/webhook/whatsapp', payload: montarPayload() });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });

      // Contrato T4 literal: sessionId = remoteJid sem "@s.whatsapp.net".
      expect(ctx.handleMessage).toHaveBeenCalledTimes(1);
      expect(ctx.handleMessage.mock.calls[0][0]).toEqual({
        sessionId: SESSION_ID,
        text: 'quais são os horários?',
        pushName: 'Pessoa Teste',
      });
      // Claim anti-replay gravado antes de processar (PK source+evolution id).
      expect(ctx.supa.stores.processed_events).toEqual([
        expect.objectContaining({ source: 'evolution', external_event_id: 'evt-1' }),
      ]);

      // RAG real consultado 1x; IA primária 1x com temperature 0.1 só com o chunk.
      expect(ctx.supa.rpc).toHaveBeenCalledTimes(1);
      expect(ctx.supa.rpc.mock.calls[0][0]).toBe('match_documents');
      expect(ctx.openRouterCreate).toHaveBeenCalledTimes(1);
      expect(ctx.groqCreate).not.toHaveBeenCalled();
      const requestIa = ctx.openRouterCreate.mock.calls[0][0];
      expect(requestIa.temperature).toBe(0.1);
      expect(JSON.stringify(requestIa.messages)).toContain('9h-18h');

      // 1 envio fundamentado no chunk, sem repetir saudação/menu.
      expect(ctx.envios).toHaveLength(1);
      expect(ctx.envios[0].sessionId).toBe(SESSION_ID);
      expect(ctx.envios[0].text).toContain('9h-18h');
      expect(ctx.envios[0].text).not.toContain(CUMPRIMENTO_TEXT);
    } finally {
      await ctx.app.close();
    }
  });

  it('replay do mesmo evento (mesmo key.id) é ignorado como duplicado sem segundo envio', async () => {
    const ctx = montarCompleto();
    try {
      const payload = montarPayload({ id: 'evt-repetido' });
      const primeira = await ctx.app.inject({ method: 'POST', url: '/webhook/whatsapp', payload });
      const replay = await ctx.app.inject({ method: 'POST', url: '/webhook/whatsapp', payload });

      expect(primeira.statusCode).toBe(200);
      expect(primeira.json()).toEqual({ received: true });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual({ ignored: true, reason: 'duplicado' });
      expect(ctx.envios).toHaveLength(1);
      expect(ctx.handleMessage).toHaveBeenCalledTimes(1);
    } finally {
      await ctx.app.close();
    }
  });
});

describe('webhook CT-009 — conversa já transferida é ignorada sem envio (integração)', () => {
  it('POST pós-transferência retorna ignored reason=transferida com sendMessage 0x', async () => {
    const ctx = montarCompleto({
      seed: {
        bot_conversations: [
          { id: 1, session_id: SESSION_ID, profile: null, subject: null, status: 'transferida' },
        ],
      },
    });
    try {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/webhook/whatsapp',
        payload: montarPayload({ id: 'evt-pos-transferencia' }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ignored: true, reason: 'transferida' });
      expect(ctx.sendMessage).toHaveBeenCalledTimes(0);
      expect(ctx.envios).toHaveLength(0);
      expect(ctx.openRouterCreate).not.toHaveBeenCalled();
      expect(ctx.supa.stores.chat_history).toHaveLength(0);
    } finally {
      await ctx.app.close();
    }
  });
});

describe('webhook — payload inválido 400 e segredo inválido 401 (aceite §4)', () => {
  it('payload sem estrutura de evento retorna 400 payload_invalido sem processar', async () => {
    const ctx = montarCompleto();
    try {
      const casos = [
        {},
        { event: 'messages.upsert', instance: INSTANCE, data: {} },
        {
          event: 'messages.upsert',
          instance: INSTANCE,
          data: { key: { id: 'evt-sem-remetente' }, message: { conversation: 'oi' } },
        },
      ];
      for (const payload of casos) {
        const res = await ctx.app.inject({ method: 'POST', url: '/webhook/whatsapp', payload });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: 'payload_invalido' });
      }
      expect(ctx.handleMessage).not.toHaveBeenCalled();
      expect(ctx.envios).toHaveLength(0);
      expect(ctx.supa.stores.processed_events).toHaveLength(0);
    } finally {
      await ctx.app.close();
    }
  });

  it('segredo configurado: header ausente/errado retorna 401 nao_autorizado; header correto processa', async () => {
    const ctx = montarCompleto({ webhookSecret: 'segredo-teste' });
    try {
      const semHeader = await ctx.app.inject({ method: 'POST', url: '/webhook/whatsapp', payload: montarPayload({ id: 'evt-s1' }) });
      expect(semHeader.statusCode).toBe(401);
      expect(semHeader.json()).toEqual({ error: 'nao_autorizado' });

      const errado = await ctx.app.inject({
        method: 'POST',
        url: '/webhook/whatsapp',
        payload: montarPayload({ id: 'evt-s2' }),
        headers: { 'x-webhook-secret': 'segredo-errado' },
      });
      expect(errado.statusCode).toBe(401);
      expect(errado.json()).toEqual({ error: 'nao_autorizado' });
      expect(ctx.handleMessage).not.toHaveBeenCalled();
      expect(ctx.envios).toHaveLength(0);

      const correto = await ctx.app.inject({
        method: 'POST',
        url: '/webhook/whatsapp',
        payload: montarPayload({ id: 'evt-s3' }),
        headers: { 'x-webhook-secret': 'segredo-teste' },
      });
      expect(correto.statusCode).toBe(200);
      expect(correto.json()).toEqual({ received: true });
      expect(ctx.envios).toHaveLength(1);
    } finally {
      await ctx.app.close();
    }
  });
});

describe('webhook — filtros ignorados sem envio (aceite §4)', () => {
  it.each([
    { nome: 'eco fromMe', payload: { fromMe: true }, options: {}, reason: 'from_me' },
    { nome: 'grupo com BOT_RESPOND_IN_GROUPS=false', payload: { remoteJid: '120207000000000000@g.us' }, options: {}, reason: 'grupo' },
    { nome: 'sem conversation (mídia)', payload: { conversation: null }, options: {}, reason: 'sem_texto' },
    { nome: 'portão ATENDIMENTO_ATIVO=false', payload: {}, options: { atendimentoAtivo: false }, reason: 'atendimento_inativo' },
    { nome: 'instância divergente', payload: { instance: 'outra-instancia' }, options: {}, reason: 'instancia_divergente' },
  ])('$nome => 200 ignored sem processar', async (caso) => {
    const ctx = montarCompleto(caso.options);
    try {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/webhook/whatsapp',
        payload: montarPayload({ id: `evt-${caso.reason}`, ...caso.payload }),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ignored: true, reason: caso.reason });
      expect(ctx.handleMessage).not.toHaveBeenCalled();
      expect(ctx.sendMessage).not.toHaveBeenCalled();
      expect(ctx.envios).toHaveLength(0);
    } finally {
      await ctx.app.close();
    }
  });
});

describe('server bootstrap — /health, PORT e shutdown gracioso (aceite §4)', () => {
  it('GET /health retorna 200 {status:ok} no app montado pelo composition root', async () => {
    const supa = criarSupabaseFake();
    supa.rpc = vi.fn(async () => ({ data: [], error: null }));
    const app = buildServer({
      supabaseClient: supa,
      logger: criarLoggerFake(),
      evolutionClient: { sendMessage: vi.fn(async () => {}), sendPresence: vi.fn(async () => true), checkSession: vi.fn(async () => true) },
      atendimentoAtivo: true,
      webhookSecret: '',
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
    } finally {
      await app.close();
    }
  });

  it('parsePort aceita inteiro 0–65535 com default 3000 e rejeita o resto; boot com PORT inválido falha explicitamente', async () => {
    expect(parsePort(undefined)).toBe(3000);
    expect(parsePort('8080')).toBe(8080);
    expect(parsePort(0)).toBe(0);
    for (const invalido of [-1, 65536, 1.5, 'abc', '30a']) {
      expect(() => parsePort(invalido)).toThrow(/PORT/);
    }
    const supa = criarSupabaseFake();
    supa.rpc = vi.fn(async () => ({ data: [], error: null }));
    await expect(startServer({
      port: 65536,
      supabaseClient: supa,
      logger: criarLoggerFake(),
      evolutionClient: { sendMessage: vi.fn(async () => {}), sendPresence: vi.fn(async () => true), checkSession: vi.fn(async () => true) },
      checkSessionOnBoot: false,
      gracefulShutdown: false,
    })).rejects.toThrow(/PORT/);
  });

  it('gracefulShutdown loga servidor_encerrando com o sinal e fecha o app 1x', async () => {
    const logger = criarLoggerFake();
    const close = vi.fn(async () => {});
    await gracefulShutdown({ close }, logger, 'SIGTERM');
    expect(close).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0][0]).toBe('servidor_encerrando');
    expect(logger.info.mock.calls[0][1]).toEqual(expect.objectContaining({ sinal: 'SIGTERM' }));
  });
});
