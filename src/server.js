// Bootstrap Fastify + webhook Evolution + composition root (tech_spec
// §4.1/§5.1, T5). Desenho da referência (cattleya bot/src/server.js):
// valida segredo/estrutura, aplica portão e filtros, faz o claim
// anti-replay em `processed_events` ANTES de processar, normaliza o evento
// para o contrato interno da T4 ({ sessionId, text, pushName? }) e responde
// 200 {received:true} ou {ignored:true,reason}; payload sem estrutura é
// 400 e segredo inválido (quando configurado) é 401.
// MCP opcional (T6): este composition root instancia o cliente das envs
// `MCP_*` e só o injeta quando configurado — sem `MCP_*`, `mcpClient` é
// null e o núcleo roda idêntico ao básico.

import 'dotenv/config';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { createEvolutionClient } from './evolutionClient.js';
import { createLogger, errorType, maskIdentifier, maskPhone } from './logger.js';
import { createConversationService } from './services/conversationService.js';
import { createHandoffService } from './services/handoffService.js';
import { createIaService } from './services/iaService.js';
import { createKnowledgeService } from './services/knowledgeService.js';
import { createMcpClient } from './services/mcpClient.js';
import { createMemoryService } from './services/memoryService.js';
import { createSupabaseClient } from './supabaseClient.js';

function isRecord(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function parseBooleanEnv(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'true';
}

function getHeader(request, name) {
  const value = request?.headers?.[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

// Sessão = remoteJid sem o sufixo de domínio ("@s.whatsapp.net" no privado,
// "@g.us" em grupo): contrato da T4 (sessionId sem o sufixo).
function sessionIdFromRemoteJid(remoteJid) {
  if (typeof remoteJid !== 'string') return null;
  const localPart = remoteJid.trim().split('@')[0]?.trim();
  return localPart ? localPart : null;
}

function isGroupRemoteJid(remoteJid) {
  return typeof remoteJid === 'string' && remoteJid.trim().endsWith('@g.us');
}

function isMessageUpsertEvent(eventType) {
  if (typeof eventType !== 'string') return false;
  const normalized = eventType.trim().toLowerCase();
  return normalized === 'messages.upsert' || normalized === 'message.upsert';
}

// Claim anti-replay: PRIMEIRO a gravar vence; colisão de PK (23505) é replay.
// Outro erro é falha de infraestrutura — quem chama loga mascarado e
// responde 500 para o canal poder reentregar (o evento ainda não foi
// processado nem consumido).
async function claimProcessedEvent({ supabaseClient, source = 'evolution', externalEventId } = {}) {
  if (!supabaseClient || typeof supabaseClient.from !== 'function') {
    throw new TypeError('supabaseClient válido é necessário para registrar o evento.');
  }
  if (!source || !externalEventId) {
    throw new TypeError('source e externalEventId são necessários para registrar o evento.');
  }

  const { error } = await supabaseClient
    .from('processed_events')
    .insert({ source, external_event_id: externalEventId });

  if (!error) return true;
  if (error.code === '23505') return false;

  const wrapped = new Error('Falha ao registrar evento processado.');
  wrapped.code = error.code ?? 'CLAIM_FAILED';
  wrapped.cause = error;
  throw wrapped;
}

/**
 * Factory do handler Fastify do webhook (rota real via `app.inject` nos
 * testes, sem porta de rede). Deps da T5; `handleIncomingMessage` é aceito
 * como alias de `handleMessage` (nome do método da T4).
 *
 * @param {{ handleMessage?: Function, handleIncomingMessage?: Function,
 *   supabaseClient?: object, webhookSecret?: string, instance?: string,
 *   atendimentoAtivo?: boolean, respondInGroups?: boolean, logger?: object }} deps
 */
export function createWebhookHandler(deps = {}) {
  const logger = deps.logger ?? createLogger();
  const handleMessage = deps.handleMessage ?? deps.handleIncomingMessage;
  if (typeof handleMessage !== 'function') {
    throw new TypeError('createWebhookHandler requer handleMessage (conversationService da T4).');
  }

  const webhookSecret = deps.webhookSecret ?? process.env.WEBHOOK_SECRET ?? '';
  const expectedInstance = deps.instance ?? process.env.EVOLUTION_INSTANCE;
  const atendimentoAtivo =
    deps.atendimentoAtivo ?? parseBooleanEnv(process.env.ATENDIMENTO_ATIVO);
  // Grupos ignorados por padrão; BOT_RESPOND_IN_GROUPS=true processa em grupo.
  const respondInGroups =
    deps.respondInGroups ?? parseBooleanEnv(process.env.BOT_RESPOND_IN_GROUPS);
  const supabaseClient = deps.supabaseClient;

  function ignored(reply, reason, sessionId) {
    logger.info('evento_ignorado', {
      servico: 'webhook',
      motivo: reason,
      sessaoMascarada: sessionId ? maskPhone(sessionId) : null,
    });
    return reply.code(200).send({ ignored: true, reason });
  }

  return async function webhookHandler(request, reply) {
    // Segredo opcional primeiro: sem credencial válida nada é processado.
    if (webhookSecret && !secretMatches(getHeader(request, 'x-webhook-secret'), webhookSecret)) {
      logger.warn('webhook_segredo_invalido', { servico: 'webhook' });
      return reply.code(401).send({ error: 'nao_autorizado' });
    }

    const body = request?.body;
    const data = isRecord(body?.data) ? body.data : null;
    const key = isRecord(data?.key) ? data.key : null;
    const sessionId = key ? sessionIdFromRemoteJid(key.remoteJid) : null;
    if (!isRecord(body) || !data || !key || !sessionId) {
      logger.warn('webhook_payload_invalido', { servico: 'webhook' });
      return reply.code(400).send({ error: 'payload_invalido' });
    }

    const externalEventId =
      typeof key.id === 'string' && key.id.trim() ? key.id : null;
    const conversation = isRecord(data.message) ? data.message.conversation : undefined;
    const text = typeof conversation === 'string' ? conversation.trim() : '';

    if (!isMessageUpsertEvent(body.event)) {
      return ignored(reply, 'evento_nao_suportado', sessionId);
    }
    if (expectedInstance && typeof body.instance === 'string' && body.instance && body.instance !== expectedInstance) {
      return ignored(reply, 'instancia_divergente', sessionId);
    }
    if (key.fromMe === true) return ignored(reply, 'from_me', sessionId);
    if (isGroupRemoteJid(key.remoteJid) && !respondInGroups) {
      return ignored(reply, 'grupo', sessionId);
    }
    if (!text) return ignored(reply, 'sem_texto', sessionId);
    if (!externalEventId) return ignored(reply, 'sem_identificador', sessionId);
    if (!atendimentoAtivo) return ignored(reply, 'atendimento_inativo', sessionId);

    let claimed;
    try {
      claimed = await claimProcessedEvent({
        supabaseClient,
        source: 'evolution',
        externalEventId,
      });
    } catch (err) {
      logger.error('webhook_claim_falhou', {
        servico: 'webhook',
        evento_mascarado: maskIdentifier(externalEventId),
        erro_tipo: errorType(err),
        codigo: err?.code ?? null,
      });
      return reply.code(500).send({ error: 'internal_error' });
    }
    if (!claimed) return ignored(reply, 'duplicado', sessionId);

    try {
      const event = { sessionId, text };
      if (typeof data.pushName === 'string' && data.pushName.trim()) {
        event.pushName = data.pushName.trim();
      }
      const result = await handleMessage(event);
      if (result?.ignored === true) {
        const reason =
          typeof result.reason === 'string' && result.reason ? result.reason : 'ignorado';
        return ignored(reply, reason, sessionId);
      }
      return reply.code(200).send({ received: true });
    } catch (err) {
      logger.error('erro_inesperado', {
        servico: 'webhook',
        sessaoMascarada: maskPhone(sessionId),
        erro_tipo: errorType(err),
      });
      return reply.code(500).send({ error: 'internal_error' });
    }
  };
}

// Porta pura e testável (AP-28): valida/remete erro; quem chama (boot)
// decide abortar. Ausente => 3000 (default didático); presente deve ser
// inteiro 0–65535 (0 = porta efêmera do SO).
export function parsePort(value) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    return 3000;
  }
  const parsed =
    typeof value === 'string'
      ? (/^\d+$/.test(value.trim()) ? Number.parseInt(value.trim(), 10) : NaN)
      : value;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new TypeError('PORT deve ser um inteiro válido entre 0 e 65535.');
  }
  return parsed;
}

export async function gracefulShutdown(app, logger, signal) {
  logger.info('servidor_encerrando', { servico: 'server', sinal: signal });
  await app.close();
}

// MCP só entra na conversa se estiver configurado de verdade; cliente
// injetado malformado ou desligado vira null (fluxo básico), sem exceções.
function mcpClientConfiguradoOuNull(client) {
  try {
    return client && typeof client.isConfigured === 'function' && client.isConfigured()
      ? client
      : null;
  } catch {
    return null;
  }
}

function createEvolutionFromDeps(deps, logger) {
  return (
    deps.evolutionClient ??
    createEvolutionClient({
      baseUrl: deps.evolutionBaseUrl,
      apikey: deps.evolutionApikey ?? deps.evolutionApiKey,
      instance: deps.evolutionInstance,
      timeoutMs: deps.evolutionTimeoutMs,
      fetchImpl: deps.fetchImpl,
      logger,
    })
  );
}

/**
 * Composition root (T1–T6): monta o app Fastify sem escutar —
 * `startServer` é quem faz listen/boot/shutdown.
 */
export function buildServer(deps = {}) {
  const logger = deps.logger ?? createLogger();
  const supabaseClient = deps.supabaseClient ?? createSupabaseClient();
  const evolutionClient = createEvolutionFromDeps(deps, logger);

  const knowledge = deps.knowledge ?? createKnowledgeService({ supabaseClient, logger });
  const ia = deps.ia ?? createIaService({ logger });
  const memory = deps.memory ?? createMemoryService({ supabaseClient, logger });
  const handoff = deps.handoff ?? createHandoffService({ supabaseClient, memory, logger });

  // Cliente MCP opcional (T6) das envs `MCP_*` (deps `mcp*` sobrescrevem),
  // injetado só quando configurado; o fechamento do filho stdio é ligado
  // ao `onClose` do app logo abaixo.
  const mcpClient = mcpClientConfiguradoOuNull(
    deps.mcpClient ??
      createMcpClient({
        transport: deps.mcpTransport,
        url: deps.mcpUrl,
        command: deps.mcpCommand,
        token: deps.mcpToken,
        timeoutMs: deps.mcpTimeoutMs,
        logger,
        spawnFn: deps.mcpSpawnFn,
        fetchImpl: deps.mcpFetchImpl,
      }),
  );

  const conversationService = createConversationService({
    knowledge,
    ia,
    memory,
    handoff,
    sendMessage: evolutionClient.sendMessage,
    mcpClient,
    // Tool demo opt-in: dep explícita vence; sem ela, o conversationService
    // lê MCP_DEMO_TOOL do env (default vazio = nenhuma chamada na conversa).
    mcpDemoTool: deps.mcpDemoTool,
    logger,
  });
  const handleMessage = deps.handleMessage ?? conversationService.handleIncomingMessage;

  const app = Fastify({ logger: false });
  if (mcpClient && typeof mcpClient.close === 'function') {
    app.addHook('onClose', async () => {
      try {
        await mcpClient.close();
      } catch {
        // Fechar o cliente MCP nunca pode derrubar o shutdown do servidor.
      }
    });
  }
  app.get('/health', async () => ({ status: 'ok' }));
  app.post(
    '/webhook/whatsapp',
    createWebhookHandler({
      handleMessage,
      supabaseClient,
      webhookSecret: deps.webhookSecret,
      instance: deps.instance ?? deps.evolutionInstance,
      atendimentoAtivo: deps.atendimentoAtivo,
      respondInGroups: deps.respondInGroups,
      logger,
    }),
  );
  return app;
}

export async function startServer(deps = {}) {
  // Validação pura ANTES de montar serviços: PORT inválido falha o boot na hora.
  const port = parsePort(deps.port ?? process.env.PORT);
  const host = deps.host ?? '127.0.0.1';
  const logger = deps.logger ?? createLogger();
  const evolutionClient = createEvolutionFromDeps(deps, logger);

  const app = buildServer({ ...deps, logger, evolutionClient });

  await app.listen({ port, host });
  const actualPort = app.server.address()?.port ?? port;
  logger.info('servidor_iniciado', { servico: 'server', porta: actualPort });

  if (deps.checkSessionOnBoot !== false) {
    const sessionUp = await evolutionClient.checkSession().catch(() => false);
    if (!sessionUp) {
      logger.warn('sessao_canal_indisponivel', { servico: 'server' });
    }
  }

  if (deps.gracefulShutdown !== false) {
    let closing = false;
    const shutdown = async (signal) => {
      if (closing) return;
      closing = true;
      try {
        await gracefulShutdown(app, logger, signal);
      } finally {
        process.exit(0);
      }
    };
    process.once('SIGINT', () => {
      void shutdown('SIGINT');
    });
    process.once('SIGTERM', () => {
      void shutdown('SIGTERM');
    });
  }

  return app;
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  startServer().catch((err) => {
    const logger = createLogger();
    logger.error('servidor_falhou', {
      servico: 'server',
      erro_tipo: errorType(err),
    });
    process.exit(1);
  });
}
