import { describe, expect, it, vi } from 'vitest';
import { TRANSFERENCIA_TEXT, createConversationService } from '../src/services/conversationService.js';
import { createHandoffService } from '../src/services/handoffService.js';
import { createMemoryService } from '../src/services/memoryService.js';

// CT-008 — INVARIANT: pedido explícito de humano grava handoffs(pendente)
// ANTES de marcar transferida e confirma com exatamente 1 envio
// === TRANSFERENCIA_TEXT (ordem do tech_spec §7.4), sem RAG nem IA.
// OWNING_LAYER: unit (fakes só no Supabase e no canal injetados).

const SESSION_ID = '5511999998888';

function criarSupabaseFake(seed = {}, { falharInsertHandoffs = false } = {}) {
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
      if (this.mode === 'insert' && this.table === 'handoffs' && falharInsertHandoffs) {
        return { data: null, error: { code: '42501', message: 'insert negado (fake)' } };
      }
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

const conversaAtiva = () => ({
  id: 1,
  session_id: SESSION_ID,
  profile: null,
  subject: null,
  status: 'ativa',
});

describe('handoffService (CT-008)', () => {
  it('CT-008 pedido explícito grava handoff pendente, marca transferida e confirma 1x', async () => {
    const supa = criarSupabaseFake({ bot_conversations: [conversaAtiva()] });
    const logger = criarLoggerFake();
    const memory = createMemoryService({ supabaseClient: supa, logger });
    const handoff = createHandoffService({ supabaseClient: supa, memory, logger });
    const knowledge = { search: vi.fn(async () => ({ chunks: [], covered: false })) };
    const ia = { answer: vi.fn(async () => ({ text: 'x', provider: 'fake', model: 'fake', degraded: false })) };
    const envios = [];
    const service = createConversationService({
      knowledge,
      ia,
      memory,
      handoff,
      sendMessage: vi.fn(async (sessionId, text) => { envios.push({ sessionId, text }); }),
      logger,
    });

    const resultado = await service.handleIncomingMessage({
      sessionId: SESSION_ID,
      text: 'quero falar com atendente',
    });

    expect(resultado).toEqual({ received: true, action: 'transferencia' });
    // Handoff registrado como pendente, com o motivo canônico.
    expect(supa.stores.handoffs).toHaveLength(1);
    expect(supa.stores.handoffs[0]).toMatchObject({
      session_id: SESSION_ID,
      reason: 'pedido_explicito',
      status: 'pendente',
    });
    // Ordem §7.4: o insert do handoff precede o upsert `transferida`.
    const idxInsert = supa.ops.findIndex((o) => o.tipo === 'insert' && o.tabela === 'handoffs');
    const idxTransferida = supa.ops.findIndex(
      (o) => o.tipo === 'upsert' && o.tabela === 'bot_conversations' && o.row.status === 'transferida',
    );
    expect(idxInsert).toBeGreaterThanOrEqual(0);
    expect(idxTransferida).toBeGreaterThan(idxInsert);
    expect(supa.stores.bot_conversations[0].status).toBe('transferida');
    // Confirmação única e literal; nenhum RAG/IA neste turno.
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(TRANSFERENCIA_TEXT);
    expect(knowledge.search).not.toHaveBeenCalled();
    expect(ia.answer).not.toHaveBeenCalled();
  });

  it('extra: transfer() direto gera resumo sem PII (sem número nem conteúdo) e silencia a conversa', async () => {
    const supa = criarSupabaseFake({
      bot_conversations: [{ ...conversaAtiva(), profile: 'varejo-demo', subject: 'horarios' }],
      chat_history: [
        { id: 1, session_id: SESSION_ID, role: 'user', content: 'mensagem-secreta-ficticia', created_at: new Date().toISOString() },
        { id: 2, session_id: SESSION_ID, role: 'assistant', content: 'resposta-ficticia', created_at: new Date(Date.now() + 1000).toISOString() },
      ],
    });
    const logger = criarLoggerFake();
    const memory = createMemoryService({ supabaseClient: supa, logger });
    const handoff = createHandoffService({ supabaseClient: supa, memory, logger });

    const row = await handoff.transfer(SESSION_ID);

    expect(row.status).toBe('pendente');
    expect(row.reason).toBe('pedido_explicito');
    expect(row.context_summary).toContain('perfil=varejo-demo');
    expect(row.context_summary).toContain('assunto=horarios');
    expect(row.context_summary).toContain('mensagens_janela=2');
    expect(row.context_summary).not.toContain(SESSION_ID);
    expect(row.context_summary).not.toContain('mensagem-secreta-ficticia');
    expect(supa.stores.bot_conversations[0].status).toBe('transferida');
  });

  it('extra: falha no insert propaga e NÃO marca transferida (nunca promete o não registrado)', async () => {
    const supa = criarSupabaseFake(
      { bot_conversations: [conversaAtiva()] },
      { falharInsertHandoffs: true },
    );
    const logger = criarLoggerFake();
    const memory = createMemoryService({ supabaseClient: supa, logger });
    const handoff = createHandoffService({ supabaseClient: supa, memory, logger });

    await expect(handoff.transfer(SESSION_ID)).rejects.toThrow();

    expect(supa.stores.handoffs).toHaveLength(0);
    expect(supa.stores.bot_conversations[0].status).toBe('ativa');
  });
});
