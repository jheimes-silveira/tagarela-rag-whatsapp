// Memória da conversa no Supabase (tech_spec §6.2/§7.2, T4): registros de
// conversa (bot_conversations) e histórico append-only (chat_history).
// A janela deslizante devolve as últimas BOT_HISTORY_LIMIT mensagens
// (default 15) em ordem cronológica. O corte de sessão
// (BOT_SESSION_TIMEOUT_MS, default 24h) é aplicado NA LEITURA: histórico cujo
// item mais recente expirou volta vazio, e um silêncio maior que o timeout
// entre mensagens consecutivas descarta o segmento anterior a esse silêncio
// (perfil/assunto em bot_conversations sobrevivem — vivem em outra tabela).

const DEFAULT_HISTORY_LIMIT = 15;
const DEFAULT_SESSION_TIMEOUT_MS = 86_400_000; // 24h

const VALID_ROLES = new Set(['user', 'assistant']);
const VALID_STATUSES = new Set(['menu', 'ativa', 'transferida', 'encerrada']);
const CONVERSATION_PATCH_FIELDS = ['profile', 'subject', 'status'];

function wrapError(message, error) {
  const wrapped = new Error(message);
  wrapped.code = error?.code ?? 'MEMORY_OPERATION_FAILED';
  wrapped.cause = error;
  return wrapped;
}

// Limite da janela: override valido > env BOT_HISTORY_LIMIT > default 15.
// Lido a cada chamada (env de teste pode variar sem reimportar o modulo).
function resolveHistoryLimit(override) {
  if (Number.isInteger(override) && override > 0) return override;
  const raw = typeof process.env.BOT_HISTORY_LIMIT === 'string' ? process.env.BOT_HISTORY_LIMIT.trim() : '';
  if (/^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (parsed > 0) return parsed;
  }
  return DEFAULT_HISTORY_LIMIT;
}

// Timeout de sessao: override valido (>= 0; 0 desativa o corte) > env
// BOT_SESSION_TIMEOUT_MS > default 24h. Invalido cai para o default.
function resolveSessionTimeoutMs(override) {
  if (Number.isFinite(override) && override >= 0) return override;
  const raw =
    typeof process.env.BOT_SESSION_TIMEOUT_MS === 'string' ? process.env.BOT_SESSION_TIMEOUT_MS.trim() : '';
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return DEFAULT_SESSION_TIMEOUT_MS;
}

function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new TypeError('session_id e obrigatorio para acessar a memoria da conversa.');
  }
  return sessionId.trim();
}

/**
 * Cria o servico de memoria com o cliente Supabase injetado (fronteira de
 * dados; em producao vem de createSupabaseClient, da T1).
 *
 * @param {{ supabaseClient: object, historyLimit?: number, sessionTimeoutMs?: number }} deps
 * @returns {{
 *   upsertConversation(sessionId: string, patch?: object): Promise<object>,
 *   getConversation(sessionId: string): Promise<object|null>,
 *   appendMessage(sessionId: string, role: string, content: string): Promise<object>,
 *   getRecentHistory(sessionId: string, limitOverride?: number): Promise<Array<{role: string, content: string}>>
 * }}
 */
export function createMemoryService({ supabaseClient, historyLimit, sessionTimeoutMs } = {}) {
  if (!supabaseClient || typeof supabaseClient.from !== 'function') {
    throw new TypeError('createMemoryService requer supabaseClient com from() (ver createSupabaseClient em T1).');
  }

  async function upsertConversation(sessionId, patch = {}) {
    const session = assertSessionId(sessionId);
    if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('patch da conversa deve ser um objeto.');
    }
    if (patch.status !== undefined && patch.status !== null && !VALID_STATUSES.has(patch.status)) {
      throw new TypeError(`status invalido para a conversa: ${String(patch.status)}`);
    }

    const row = { session_id: session, updated_at: new Date().toISOString() };
    for (const field of CONVERSATION_PATCH_FIELDS) {
      if (patch[field] !== undefined) row[field] = patch[field];
    }

    let data;
    let error;
    try {
      ({ data, error } = await supabaseClient
        .from('bot_conversations')
        .upsert(row, { onConflict: 'session_id' })
        .select()
        .single());
    } catch (err) {
      throw wrapError('Falha ao persistir a conversa.', err);
    }
    if (error) throw wrapError('Falha ao persistir a conversa.', error);
    return data;
  }

  async function getConversation(sessionId) {
    const session = assertSessionId(sessionId);
    let data;
    let error;
    try {
      ({ data, error } = await supabaseClient
        .from('bot_conversations')
        .select('*')
        .eq('session_id', session)
        .maybeSingle());
    } catch (err) {
      throw wrapError('Falha ao ler a conversa.', err);
    }
    if (error) throw wrapError('Falha ao ler a conversa.', error);
    return data ?? null;
  }

  async function appendMessage(sessionId, role, content) {
    const session = assertSessionId(sessionId);
    if (!VALID_ROLES.has(role)) {
      throw new TypeError("role deve ser 'user' ou 'assistant'.");
    }
    if (typeof content !== 'string' || !content.trim()) {
      throw new TypeError('content da mensagem e obrigatorio.');
    }

    let data;
    let error;
    try {
      ({ data, error } = await supabaseClient
        .from('chat_history')
        .insert({ session_id: session, role, content })
        .select()
        .single());
    } catch (err) {
      throw wrapError('Falha ao gravar a mensagem no historico.', err);
    }
    if (error) throw wrapError('Falha ao gravar a mensagem no historico.', error);
    return data;
  }

  async function getRecentHistory(sessionId, limitOverride) {
    const session = assertSessionId(sessionId);
    let data;
    let error;
    try {
      ({ data, error } = await supabaseClient
        .from('chat_history')
        .select('role, content, created_at')
        .eq('session_id', session)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(resolveHistoryLimit(limitOverride ?? historyLimit)));
    } catch (err) {
      throw wrapError('Falha ao ler o historico recente.', err);
    }
    if (error) throw wrapError('Falha ao ler o historico recente.', error);

    // Mais recentes primeiro -> ordem cronologica. O corte de sessao usa os
    // created_at crus antes de projeta-los para {role, content}.
    const chronological = [...(data ?? [])].reverse();
    const timeoutMs = resolveSessionTimeoutMs(sessionTimeoutMs);
    const times = chronological.map((row) => Date.parse(row?.created_at));

    let start = 0;
    if (timeoutMs > 0 && chronological.length > 0) {
      const newest = times.at(-1);
      // Sessao expirada por completo: a ultima interacao e antiga demais.
      if (Number.isFinite(newest) && Date.now() - newest > timeoutMs) return [];
      // Silencio longo entre duas mensagens: o contexto util e so o segmento
      // posterior ao silencio mais recente.
      for (let i = 1; i < times.length; i += 1) {
        if (Number.isFinite(times[i]) && Number.isFinite(times[i - 1]) && times[i] - times[i - 1] > timeoutMs) {
          start = i;
        }
      }
    }

    return chronological.slice(start).map((row) => ({ role: row.role, content: row.content }));
  }

  return { upsertConversation, getConversation, appendMessage, getRecentHistory };
}
