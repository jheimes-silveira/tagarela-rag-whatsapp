// Transferência para atendimento humano (tech_spec §5.1/§7.4, T4): ordem
// inviolável — (1) registra o handoff em `handoffs(status='pendente')`;
// (2) só depois marca a conversa como `transferida` (nunca silenciar sem
// registrar). O resumo de contexto é determinístico e SEM PII: apenas
// perfil/assunto/status e a contagem de mensagens da janela — nunca o
// conteúdo das mensagens nem o número da sessão.

import { createLogger, errorType, maskPhone } from '../logger.js';
import { createMemoryService } from './memoryService.js';

function wrapError(message, error) {
  const wrapped = new Error(message);
  wrapped.code = error?.code ?? 'HANDOFF_OPERATION_FAILED';
  wrapped.cause = error;
  return wrapped;
}

// Resumo determinístico sem PII: só metadados estruturais já existentes.
// Campo ausente é omitido — nunca inventado.
function buildContextSummary(conversation, history) {
  const parts = [];
  if (conversation?.profile) parts.push(`perfil=${conversation.profile}`);
  if (conversation?.subject) parts.push(`assunto=${conversation.subject}`);
  if (conversation?.status) parts.push(`status=${conversation.status}`);
  if (Array.isArray(history) && history.length > 0) parts.push(`mensagens_janela=${history.length}`);
  return parts.length > 0 ? parts.join(', ') : 'sem_contexto';
}

/**
 * Cria o serviço de handoff com Supabase e memória injetados (fronteiras).
 * Sem `memory`, monta uma a partir do mesmo `supabaseClient` — mesma
 * composição que o bootstrap faz ao injetar as duas peças prontas.
 *
 * @param {{ supabaseClient: object, memory?: object, logger?: object }} deps
 * @returns {{ transfer(sessionId: string, options?: { reason?: string }): Promise<object> }}
 */
export function createHandoffService({ supabaseClient, memory, logger } = {}) {
  if (!supabaseClient || typeof supabaseClient.from !== 'function') {
    throw new TypeError('createHandoffService requer supabaseClient com from() (ver createSupabaseClient em T1).');
  }
  const log = logger ?? createLogger();
  const mem =
    memory ??
    createMemoryService({ supabaseClient, logger: log });
  for (const method of ['getConversation', 'getRecentHistory', 'upsertConversation']) {
    if (typeof mem[method] !== 'function') {
      throw new TypeError(`createHandoffService requer memory.${method}() (ver createMemoryService em T4).`);
    }
  }

  async function transfer(sessionId, { reason = 'pedido_explicito' } = {}) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new TypeError('session_id é obrigatório para registrar a transferência.');
    }
    const session = sessionId.trim();
    const motivo = typeof reason === 'string' && reason.trim() ? reason.trim() : 'pedido_explicito';

    // Contexto é best-effort: falha ao ler conversa/histórico degrada o
    // resumo (warn mascarado), nunca bloqueia o registro do handoff.
    let conversation = null;
    try {
      conversation = await mem.getConversation(session);
    } catch (err) {
      log.warn('handoff_conversa_indisponivel', {
        servico: 'handoffService',
        sessaoMascarada: maskPhone(session),
        erroTipo: errorType(err),
      });
    }
    let history = [];
    try {
      history = await mem.getRecentHistory(session);
    } catch (err) {
      log.warn('handoff_historico_indisponivel', {
        servico: 'handoffService',
        sessaoMascarada: maskPhone(session),
        erroTipo: errorType(err),
      });
    }

    const contextSummary = buildContextSummary(conversation, history);

    // (1) Registra primeiro: se o insert falhar, PROPAGA — a conversa decide
    // a degradação honesta e nunca promete uma transferência não registrada.
    let handoff;
    try {
      const { data, error } = await supabaseClient
        .from('handoffs')
        .insert({
          session_id: session,
          reason: motivo,
          context_summary: contextSummary,
          status: 'pendente',
        })
        .select()
        .single();
      if (error) throw wrapError('Falha ao registrar a transferência.', error);
      handoff = data;
    } catch (err) {
      log.error('handoff_registro_falhou', {
        servico: 'handoffService',
        sessaoMascarada: maskPhone(session),
        erroTipo: errorType(err),
      });
      throw err instanceof Error && err.code ? err : wrapError('Falha ao registrar a transferência.', err);
    }

    // (2) Só agora marca `transferida`. Se este upsert falhar DEPOIS do
    // insert, o handoff pendente já preserva o pedido (a equipe assume por
    // ele): loga mascarado e não propaga, para a pessoa receber a
    // confirmação normalmente.
    try {
      await mem.upsertConversation(session, { status: 'transferida' });
    } catch (err) {
      log.error('handoff_status_falhou', {
        servico: 'handoffService',
        sessaoMascarada: maskPhone(session),
        erroTipo: errorType(err),
      });
    }

    log.info('handoff_registrado', {
      servico: 'handoffService',
      sessaoMascarada: maskPhone(session),
      motivo,
    });
    return handoff;
  }

  return { transfer };
}
