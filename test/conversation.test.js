import { describe, expect, it, vi } from 'vitest';
import {
  ABSTENCAO_TEXT,
  CUMPRIMENTO_TEXT,
  MENU_TEXT,
  createConversationService,
} from '../src/services/conversationService.js';
import { createHandoffService } from '../src/services/handoffService.js';
import { createKnowledgeService } from '../src/services/knowledgeService.js';
import { createMemoryService } from '../src/services/memoryService.js';

// CT-004 — INVARIANT: primeiro cumprimento envia CUMPRIMENTO_TEXT+MENU_TEXT
// em 1 envio e mantém status menu (sem busca, sem IA).
// CT-005 — INVARIANT: pergunta na 1ª mensagem é roteada ao RAG sem exigir
// menu; com cobertura, 1 envio com o texto da IA fundamentado no chunk.
// CT-007 — INVARIANT: similaridade 0.10 < limiar 0.35 envia exatamente
// ABSTENCAO_TEXT, com o LLM chamado 0x e sem silêncio.
// OWNING_LAYER: unit (fakes só nas fronteiras injetadas: Supabase, canal e
// IA; o knowledgeService real da T2 roda sobre o Supabase fake).

const SESSION_ID = '5511999998888';
const CHUNK_HORARIO = {
  id: 7,
  content: 'Atendimento fictício de segunda a sábado, das 9h-18h.',
  similarity: 0.9,
};

// Supabase fake em memória nos moldes do SDK: builder encadeável de
// from/select/eq/order/limit/insert/upsert + single/maybeSingle, com log de
// operações de escrita para asserções de ordem.
function criarSupabaseFake(seed = {}) {
  const stores = {
    bot_conversations: [...(seed.bot_conversations ?? [])],
    chat_history: [...(seed.chat_history ?? [])],
    handoffs: [...(seed.handoffs ?? [])],
  };
  const ops = [];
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
        const row = { id: nextId(this.table), created_at: stamp(), ...this.row };
        stores[this.table].push(row);
        ops.push({ tipo: 'insert', tabela: this.table, row: { ...row } });
        return row;
      }
      const field = this.conflict ?? 'session_id';
      const existing = stores[this.table].find((r) => r[field] === this.row[field]);
      if (existing) {
        Object.assign(existing, this.row, { updated_at: stamp() });
        ops.push({ tipo: 'upsert', tabela: this.table, row: { ...existing } });
        return existing;
      }
      const row = { id: nextId(this.table), created_at: stamp(), ...this.row };
      stores[this.table].push(row);
      ops.push({ tipo: 'upsert', tabela: this.table, row: { ...row } });
      return row;
    }
    async single() {
      if (this.mode !== 'select') return { data: { ...this.write() }, error: null };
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
      return Promise.resolve()
        .then(() => ({ data: this.rows(), error: null }))
        .then(resolve, reject);
    }
  }

  return { from: (table) => new Query(table), stores, ops };
}

function criarLoggerFake() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function montar({ supabase, knowledge, ia } = {}) {
  const supa = supabase ?? criarSupabaseFake();
  const logger = criarLoggerFake();
  const memory = createMemoryService({ supabaseClient: supa, logger });
  const handoff = createHandoffService({ supabaseClient: supa, memory, logger });
  const envios = [];
  const service = createConversationService({
    knowledge: knowledge ?? { search: vi.fn(async () => ({ chunks: [], covered: false })) },
    ia: ia ?? { answer: vi.fn(async () => ({ text: 'nao deveria ser chamada', provider: 'fake', model: 'fake', degraded: false })) },
    memory,
    handoff,
    sendMessage: vi.fn(async (sessionId, text) => { envios.push({ sessionId, text }); }),
    logger,
  });
  return { service, supa, logger, memory, envios };
}

const evento = (text) => ({ sessionId: SESSION_ID, text, pushName: 'Pessoa Teste' });

describe('conversationService (CT-004/CT-005/CT-007)', () => {
  it('CT-004 saudação em sessão nova envia cumprimento+menu 1x e mantém status menu', async () => {
    const knowledge = { search: vi.fn(async () => ({ chunks: [CHUNK_HORARIO], covered: true })) };
    const ia = { answer: vi.fn(async () => ({ text: CHUNK_HORARIO.content, provider: 'fake', model: 'fake', degraded: false })) };
    const { service, supa, envios } = montar({ knowledge, ia });

    const resultado = await service.handleIncomingMessage(evento('olá'));

    expect(resultado).toEqual({ received: true, action: 'menu' });
    expect(envios).toHaveLength(1);
    expect(envios[0].sessionId).toBe(SESSION_ID);
    expect(envios[0].text).toContain(CUMPRIMENTO_TEXT);
    expect(envios[0].text).toContain(MENU_TEXT);
    expect(supa.stores.bot_conversations).toHaveLength(1);
    expect(supa.stores.bot_conversations[0].status).toBe('menu');
    // Saudação pura não vai ao RAG nem ao LLM.
    expect(knowledge.search).not.toHaveBeenCalled();
    expect(ia.answer).not.toHaveBeenCalled();
  });

  it('CT-005 pergunta direta na 1ª mensagem responde via RAG sem passar pelo menu', async () => {
    const supa = criarSupabaseFake();
    supa.rpc = vi.fn(async () => ({ data: [CHUNK_HORARIO], error: null }));
    const embedQuery = vi.fn(async () => [0.1, 0.2, 0.3]);
    const knowledge = createKnowledgeService({ supabaseClient: supa, embedQuery, logger: criarLoggerFake() });
    const ia = {
      answer: vi.fn(async ({ chunks }) => ({
        text: chunks[0].content,
        provider: 'fake',
        model: 'fake-modelo',
        degraded: false,
      })),
    };
    const { service, envios } = montar({ supabase: supa, knowledge, ia });

    const resultado = await service.handleIncomingMessage(evento('quais horários?'));

    expect(resultado).toEqual({ received: true, action: 'resposta_ia' });
    // RAG real (T2) consultado 1x sobre a pergunta, sem exigir menu antes.
    expect(embedQuery).toHaveBeenCalledTimes(1);
    expect(supa.rpc).toHaveBeenCalledTimes(1);
    expect(supa.rpc.mock.calls[0][0]).toBe('match_documents');
    // A IA recebeu os chunks da busca e a janela com a pergunta atual.
    expect(ia.answer).toHaveBeenCalledTimes(1);
    const argIa = ia.answer.mock.calls[0][0];
    expect(argIa.chunks[0].content).toContain('9h-18h');
    expect(argIa.history).toContainEqual({ role: 'user', content: 'quais horários?' });
    // 1 envio fundamentado no chunk, sem repetir saudação/menu.
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(CHUNK_HORARIO.content);
    expect(envios[0].text).toContain('9h-18h');
    expect(envios[0].text).not.toContain(CUMPRIMENTO_TEXT);
    expect(envios[0].text).not.toContain(MENU_TEXT);
    expect(supa.stores.bot_conversations[0].status).toBe('ativa');
  });

  it('CT-007 sem cobertura (similarity 0.10) envia ABSTENCAO_TEXT exata com LLM 0x', async () => {
    const supa = criarSupabaseFake();
    supa.rpc = vi.fn(async () => ({
      data: [{ id: 9, content: 'Trecho fictício irrelevante ao tema.', similarity: 0.1 }],
      error: null,
    }));
    const knowledge = createKnowledgeService({
      supabaseClient: supa,
      embedQuery: vi.fn(async () => [0.9, 0.9]),
      logger: criarLoggerFake(),
    });
    const ia = { answer: vi.fn(async () => ({ text: 'invenção', provider: 'fake', model: 'fake', degraded: false })) };
    const { service, envios } = montar({ supabase: supa, knowledge, ia });

    const resultado = await service.handleIncomingMessage(evento('vocês vendem telescópios espaciais?'));

    expect(resultado).toEqual({ received: true, action: 'abstencao' });
    expect(ia.answer).toHaveBeenCalledTimes(0);
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(ABSTENCAO_TEXT);
  });

  it('extra: conversa transferida é ignorada com silêncio total (companion de CT-008/CT-009)', async () => {
    const supa = criarSupabaseFake({
      bot_conversations: [{ id: 1, session_id: SESSION_ID, profile: null, subject: null, status: 'transferida' }],
    });
    const knowledge = { search: vi.fn(async () => ({ chunks: [CHUNK_HORARIO], covered: true })) };
    const ia = { answer: vi.fn(async () => ({ text: 'x', provider: 'fake', model: 'fake', degraded: false })) };
    const { service, envios } = montar({ supabase: supa, knowledge, ia });

    const resultado = await service.handleIncomingMessage(evento('quais horários?'));

    expect(resultado).toEqual({ ignored: true, reason: 'transferida' });
    expect(envios).toHaveLength(0);
    expect(knowledge.search).not.toHaveBeenCalled();
    expect(ia.answer).not.toHaveBeenCalled();
    expect(supa.stores.chat_history).toHaveLength(0);
  });

  it('extra: falha inesperada do RAG degrada para abstenção (nunca silêncio) com log sem conteúdo', async () => {
    const knowledge = { search: vi.fn(async () => { throw new Error('rpc caiu (fake)'); }) };
    const ia = { answer: vi.fn(async () => ({ text: 'x', provider: 'fake', model: 'fake', degraded: false })) };
    const { service, envios, logger } = montar({ knowledge, ia });

    const resultado = await service.handleIncomingMessage(evento('pergunta-secreta-ficticia?'));

    expect(resultado).toEqual({ received: true, action: 'degradacao' });
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(ABSTENCAO_TEXT);
    expect(ia.answer).not.toHaveBeenCalled();
    const erroLog = logger.error.mock.calls.find(([e]) => e === 'erro_inesperado');
    expect(erroLog).toBeDefined();
    expect(erroLog[1].erroTipo).toBe('Error');
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('pergunta-secreta-ficticia');
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(SESSION_ID);
  });
});

describe('memoryService — janela e corte de sessão (extra)', () => {
  it('janela devolve só as últimas 15 mensagens em ordem cronológica', async () => {
    const base = Date.now() - 20 * 60_000;
    const seed = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      session_id: SESSION_ID,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg-${i + 1}`,
      created_at: new Date(base + i * 60_000).toISOString(),
    }));
    const { memory } = montar({ supabase: criarSupabaseFake({ chat_history: seed }) });

    const history = await memory.getRecentHistory(SESSION_ID);

    expect(history).toHaveLength(15);
    expect(history[0]).toEqual({ role: 'assistant', content: 'msg-6' });
    expect(history.at(-1)).toEqual({ role: 'assistant', content: 'msg-20' });
  });

  it('silêncio maior que 24h corta o segmento anterior do histórico', async () => {
    const agora = Date.now();
    const seed = [
      { id: 1, session_id: SESSION_ID, role: 'user', content: 'antiga', created_at: new Date(agora - 26 * 3_600_000).toISOString() },
      { id: 2, session_id: SESSION_ID, role: 'assistant', content: 'tambem antiga', created_at: new Date(agora - 25 * 3_600_000).toISOString() },
      { id: 3, session_id: SESSION_ID, role: 'user', content: 'nova pergunta', created_at: new Date(agora - 60_000).toISOString() },
    ];
    const { memory } = montar({ supabase: criarSupabaseFake({ chat_history: seed }) });

    const history = await memory.getRecentHistory(SESSION_ID);

    expect(history).toEqual([{ role: 'user', content: 'nova pergunta' }]);
  });
});
