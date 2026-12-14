// Orquestrador da conversa (tech_spec §5.1/§6.3, T4) — versão simplificada
// e didática do desenho de referência: recebe o evento JÁ normalizado pelo
// webhook (T5 faz o parsing HTTP e o claim anti-replay) e aplica os filtros
// de domínio sobre `bot_conversations`, nesta ordem obrigatória:
//   (1) conversa `transferida` ⇒ ignora sem enviar nada (silêncio);
//   (2) cumprimento/1ª interação sem pergunta ⇒ CUMPRIMENTO_TEXT+MENU_TEXT,
//       mantém status `menu` (menu nunca bloqueia a pergunta seguinte);
//   (3) intenção explícita de humano ⇒ handoffService + TRANSFERENCIA_TEXT;
//   (4) demais textos ⇒ knowledge.search; sem cobertura ⇒ ABSTENCAO_TEXT
//       SEM chamar a IA; com cobertura ⇒ ia.answer({chunks, history})
//       reutilizando a janela de memória, sem repetir a saudação. Com o
//       MCP opcional ligado (T6: mcpClient configurado + tool demo opt-in),
//       o resultado da tool entra como `mcpContext` delimitado não-confiável
//       ao lado dos chunks — falha dele nunca altera este fluxo.
// Erro inesperado nunca vira silêncio (RN-08): degrada para ABSTENCAO_TEXT
// com log mascarado (tech_spec §10).
//
// Formato do evento interno (contrato com a T5 — normalizar o webhook para
// exatamente isto; a T5 NÃO precisa conhecer nenhum outro formato):
//   {
//     sessionId: string,          // obrigatório: remoteJid sem sufixo
//                                 //   "@s.whatsapp.net" (número normalizado)
//     text: string,               // obrigatório: data.message.conversation
//     pushName?: string,          // opcional: nome de exibição do remetente
//   }
// Aliases aceitos por tolerância na borda: `session_id`/`senderNumber` para
// a sessão e `conversation` para o texto — o formato canônico é o acima.
//
// Retorno: { ignored: true, reason } quando nada é enviado (transferida/
// evento inválido) ou { received: true, action } com action em
// 'menu' | 'resposta_ia' | 'abstencao' | 'transferencia' | 'degradacao'.

import { createLogger, errorType, maskPhone } from '../logger.js';

// Textos canônicos (dono único: este módulo). Fictícios/genéricos, pt-BR.
export const CUMPRIMENTO_TEXT = 'Olá! Bem-vindo(a) ao atendimento de demonstração Tagarela.';
export const MENU_TEXT = [
  'Posso ajudar com informações da base de demonstração. Escolha uma opção:',
  '1 - Horários de atendimento',
  '2 - Perguntas frequentes',
  '3 - Falar com atendente',
  '',
  'Responda com o número ou faça sua pergunta diretamente.',
].join('\n');
// Abstenção honesta (RN-02): reconhece a ausência, convida a reformular e
// indica o atendente — sem prometer transferência automática.
export const ABSTENCAO_TEXT =
  'Não encontrei essa informação na base de demonstração. Pode reformular a pergunta? Se preferir, peça para falar com um atendente.';
export const TRANSFERENCIA_TEXT =
  'Transferindo para um atendente. O atendimento humano continuará a partir daqui.';

const GREETING_SET = new Set([
  'oi', 'ola', 'opa', 'alo',
  'bom dia', 'boa tarde', 'boa noite',
  'oi tudo bem', 'ola tudo bem', 'bom dia tudo bem', 'boa tarde tudo bem', 'boa noite tudo bem',
]);

const HUMAN_TARGETS = new Set(['atendente', 'humano', 'humana']);
const HUMAN_REQUEST_VERBS = new Set([
  'quero', 'preciso', 'queria', 'gostaria', 'falar', 'chamar', 'chama', 'transferir', 'passar', 'atendimento',
]);
const HUMAN_NEGATIONS = new Set(['nao', 'nunca', 'sem', 'dispenso']);
const HUMAN_EXACT_PHRASES = new Set([
  'atendente', 'humano', 'atendimento humano', 'falar com atendente', 'falar com humano',
  'falar com uma pessoa', 'quero atendente', 'preciso de atendente',
]);

// Normalização para classificação: minúsculas, sem acentos/pontuação.
function normalizedTokens(text) {
  if (typeof text !== 'string') return [];
  const normalized = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return normalized ? normalized.split(/\s+/) : [];
}

function isGreetingText(text) {
  const tokens = normalizedTokens(text);
  return tokens.length > 0 && GREETING_SET.has(tokens.join(' '));
}

// Pedido explícito de humano: alvo (atendente/humano) precedido a ≤4 palavras
// por verbo de pedido, OU turno curto exato. Negação a ≤4 palavras antes do
// alvo anula aquela ocorrência ("não quero falar com atendente" não transfere).
function hasExplicitHumanRequest(text, { inMenu = false } = {}) {
  if (typeof text !== 'string') return false;
  // Opção numérica do menu exibido: "3 - Falar com atendente".
  if (inMenu && text.trim() === '3') return true;
  const tokens = normalizedTokens(text);
  if (tokens.length === 0) return false;
  if (HUMAN_EXACT_PHRASES.has(tokens.join(' '))) return true;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!HUMAN_TARGETS.has(tokens[i])) continue;
    let negated = false;
    let hasVerb = false;
    for (let j = Math.max(0, i - 4); j < i; j += 1) {
      if (HUMAN_NEGATIONS.has(tokens[j])) negated = true;
      if (HUMAN_REQUEST_VERBS.has(tokens[j])) hasVerb = true;
    }
    if (!negated && hasVerb) return true;
  }
  return false;
}

// Resultado da tool MCP → `mcpContext` do ia.answer: texto vai literal;
// objeto no molde McpToolResult é repassado (o iaService reduz a texto no
// bloco delimitado); demais objetos (JSON parseado pelo cliente) viram JSON
// textual. Vazio/nulo ⇒ null (sem contexto, fluxo básico idêntico).
function textoDoResultadoMcp(resultado) {
  if (resultado == null) return null;
  if (typeof resultado === 'string') return resultado.trim() || null;
  if (typeof resultado === 'object') {
    if (
      Array.isArray(resultado.content)
      || typeof resultado.text === 'string'
      || typeof resultado.content === 'string'
    ) {
      return resultado;
    }
    try {
      const texto = JSON.stringify(resultado);
      return texto && texto !== 'null' ? texto : null;
    } catch {
      return null;
    }
  }
  return null;
}

function resolveEventFields(event) {
  const rawSession = event?.sessionId ?? event?.session_id ?? event?.senderNumber;
  const sessionId = typeof rawSession === 'string' && rawSession.trim() ? rawSession.trim() : null;
  const rawText = event?.text ?? event?.conversation;
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  return { sessionId, text };
}

/**
 * Cria o serviço de conversa com colaboradores injetados (fronteiras):
 * knowledge (T2: search → {chunks, covered}), ia (T3: answer → {text,...};
 * consome-se `.text`), memory (T4), handoff (T4: transfer), sendMessage
 * (fronteira do canal; T5 injeta o evolutionClient). `mcpClient?` (T6) é o
 * cliente MCP opcional: só é consultado quando configurado E com a tool
 * demo opt-in resolvida (`mcpDemoTool?` > env `MCP_DEMO_TOOL` > vazia =
 * nenhuma chamada); sem ele, fluxo idêntico ao básico.
 *
 * @param {{ knowledge: object, ia: object, memory: object, handoff: object,
 *   sendMessage: Function, mcpClient?: object, mcpDemoTool?: string,
 *   logger?: object }} deps
 * @returns {{ handleIncomingMessage(event: object): Promise<object> }}
 */
export function createConversationService(deps = {}) {
  const { knowledge, ia, memory, handoff, sendMessage, logger } = deps;
  const mcpClient = deps.mcpClient ?? null;
  const mcpDemoTool =
    typeof deps.mcpDemoTool === 'string'
      ? deps.mcpDemoTool.trim()
      : typeof process.env.MCP_DEMO_TOOL === 'string'
        ? process.env.MCP_DEMO_TOOL.trim()
        : '';

  if (!knowledge || typeof knowledge.search !== 'function') {
    throw new TypeError('createConversationService requer knowledge.search() (ver knowledgeService em T2).');
  }
  if (!ia || typeof ia.answer !== 'function') {
    throw new TypeError('createConversationService requer ia.answer() (ver iaService em T3).');
  }
  if (!memory || typeof memory.getConversation !== 'function' || typeof memory.getRecentHistory !== 'function'
    || typeof memory.appendMessage !== 'function' || typeof memory.upsertConversation !== 'function') {
    throw new TypeError('createConversationService requer memory da T4 (createMemoryService).');
  }
  if (!handoff || typeof handoff.transfer !== 'function') {
    throw new TypeError('createConversationService requer handoff.transfer() (ver handoffService em T4).');
  }
  if (typeof sendMessage !== 'function') {
    throw new TypeError('createConversationService requer sendMessage() injetado (fronteira do canal, T5).');
  }
  const log = logger ?? createLogger();

  // Enriquecimento MCP opcional (T6), só no ramo com cobertura: chama UMA
  // tool demo read-only com argumentos vazios quando o cliente está
  // configurado e o opt-in existe. Nunca lança — qualquer falha (inclusive
  // um `callTool` que rejeite fora do contrato nunca-lança do cliente real)
  // vira warn `mcp_indisponivel` mascarado + null, e a resposta segue só
  // com os chunks. `null` resolvido pelo cliente não gera segundo warn:
  // o cliente já logou a indisponibilidade na própria fronteira.
  async function buscarContextoMcp(sessionId) {
    if (!mcpClient || !mcpDemoTool) return null;
    try {
      if (typeof mcpClient.isConfigured !== 'function' || !mcpClient.isConfigured()) return null;
      if (typeof mcpClient.callTool !== 'function') {
        throw new TypeError('mcpClient configurado sem callTool().');
      }
      const resultado = await mcpClient.callTool(mcpDemoTool, {});
      return textoDoResultadoMcp(resultado);
    } catch (err) {
      log.warn('mcp_indisponivel', {
        servico: 'conversationService',
        sessaoMascarada: maskPhone(sessionId),
        erroTipo: errorType(err),
      });
      return null;
    }
  }

  // Envio único + registro dos turnos user/assistant APÓS o envio
  // bem-sucedido (tech_spec §7.4) — falha de envio não grava nenhum dos
  // dois. Falha ao registrar não desfaz a entrega: só loga, sem impedir
  // o registro do outro turno.
  async function sendAndRecord(sessionId, userText, assistantText) {
    await sendMessage(sessionId, assistantText);
    try {
      await memory.appendMessage(sessionId, 'user', userText);
    } catch (err) {
      log.warn('historico_usuario_falhou', {
        servico: 'conversationService',
        sessaoMascarada: maskPhone(sessionId),
        erroTipo: errorType(err),
      });
    }
    try {
      await memory.appendMessage(sessionId, 'assistant', assistantText);
    } catch (err) {
      log.warn('historico_assistente_falhou', {
        servico: 'conversationService',
        sessaoMascarada: maskPhone(sessionId),
        erroTipo: errorType(err),
      });
    }
  }

  async function handleIncomingMessage(event) {
    const { sessionId, text } = resolveEventFields(event);
    if (!sessionId || !text) {
      log.warn('evento_ignorado', { servico: 'conversationService', motivo: 'evento_invalido' });
      return { ignored: true, reason: 'evento_invalido' };
    }

    try {
      const conversation = await memory.getConversation(sessionId);

      // (1) Transferida: silêncio total — sem envio, sem busca, sem registro.
      if (conversation?.status === 'transferida') {
        log.info('evento_ignorado', {
          servico: 'conversationService',
          motivo: 'transferida',
          sessaoMascarada: maskPhone(sessionId),
        });
        return { ignored: true, reason: 'transferida' };
      }

      const isNewSession = conversation == null;

      // (2) Cumprimento na abertura (sessão nova ou ainda no menu, sem menu
      // já exibido no histórico): cumprimento+menu num envio só, status menu.
      const inMenu = isNewSession || conversation.status === 'menu';
      if (isGreetingText(text) && inMenu) {
        const prior = await memory.getRecentHistory(sessionId);
        const menuAlreadyShown = prior.some(
          (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes(MENU_TEXT),
        );
        if (!menuAlreadyShown) {
          await memory.upsertConversation(sessionId, { status: 'menu' });
          await sendAndRecord(sessionId, text, `${CUMPRIMENTO_TEXT}\n\n${MENU_TEXT}`);
          return { received: true, action: 'menu' };
        }
      }

      // (3) Pedido explícito de humano: registra o handoff (que marca
      // `transferida`) e só então confirma — nunca promete o não registrado.
      if (hasExplicitHumanRequest(text, { inMenu })) {
        try {
          await handoff.transfer(sessionId, { reason: 'pedido_explicito' });
        } catch (err) {
          log.error('handoff_falhou_na_conversa', {
            servico: 'conversationService',
            sessaoMascarada: maskPhone(sessionId),
            erroTipo: errorType(err),
          });
          try {
            await memory.upsertConversation(sessionId, { status: 'ativa' });
          } catch (upsertErr) {
            log.warn('status_ativa_falhou', {
              servico: 'conversationService',
              sessaoMascarada: maskPhone(sessionId),
              erroTipo: errorType(upsertErr),
            });
          }
          await sendAndRecord(sessionId, text, ABSTENCAO_TEXT);
          return { received: true, action: 'abstencao' };
        }
        await sendAndRecord(sessionId, text, TRANSFERENCIA_TEXT);
        return { received: true, action: 'transferencia' };
      }

      // (4) Pergunta direta (menu nunca bloqueia, RN-01): RAG → IA ou abstenção.
      await memory.upsertConversation(sessionId, { status: 'ativa' });
      const { chunks, covered } = await knowledge.search(text);
      if (!covered || !Array.isArray(chunks) || chunks.length === 0) {
        await sendAndRecord(sessionId, text, ABSTENCAO_TEXT);
        return { received: true, action: 'abstencao' };
      }

      // Janela da IA montada em memória (§7.4): o turno atual ainda não foi
      // persistido — entra só aqui, nunca via append pré-envio.
      const historyAnterior = await memory.getRecentHistory(sessionId);
      const history = [...historyAnterior, { role: 'user', content: text }];
      // MCP opcional (T6) entra só aqui, ao lado dos chunks já cobertos;
      // sem contexto, a chamada ao ia.answer é exatamente a do fluxo básico.
      const mcpContext = await buscarContextoMcp(sessionId);
      const answerParams = { chunks, history };
      if (mcpContext) answerParams.mcpContext = mcpContext;
      const answer = await ia.answer(answerParams);
      const answerText = typeof answer?.text === 'string' && answer.text.trim() ? answer.text : ABSTENCAO_TEXT;
      await sendAndRecord(sessionId, text, answerText);
      return { received: true, action: answerText === ABSTENCAO_TEXT ? 'abstencao' : 'resposta_ia' };
    } catch (err) {
      // RN-08: erro inesperado nunca vira silêncio. Loga mascarado (só o tipo)
      // e tenta UMA degradação honesta; se o canal também falhar, encerra sem
      // propagar stack à pessoa nem ao webhook.
      log.error('erro_inesperado', {
        servico: 'conversationService',
        sessaoMascarada: maskPhone(sessionId),
        erroTipo: errorType(err),
      });
      try {
        // Degradação também é um envio: user/assistant só são persistidos
        // depois dele (§7.4), via o mesmo sendAndRecord dos demais ramos.
        await sendAndRecord(sessionId, text, ABSTENCAO_TEXT);
      } catch (sendErr) {
        log.error('degradacao_honesta_falhou', {
          servico: 'conversationService',
          sessaoMascarada: maskPhone(sessionId),
          erroTipo: errorType(sendErr),
        });
      }
      return { received: true, action: 'degradacao' };
    }
  }

  return { handleIncomingMessage };
}
