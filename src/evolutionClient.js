// Cliente Evolution API (tech_spec §8, T5): envio de texto, presença e
// checagem de sessão contra a instância WhatsApp local. Timeout único por
// env `EVOLUTION_TIMEOUT_MS` (default 10s), SEM retry (v1 didática): falha
// de envio vira EvolutionApiError tipado, tratado pelo chamador com log
// mascarado — nunca stack nem corpo do provedor chegam à pessoa.
// `sendPresence`/`checkSession` nunca lançam: presença é decorativa e a
// checagem de boot só precisa saber se a sessão está `open`.

import { createLogger, errorType, maskIdentifier, maskPhone } from './logger.js';

const DEFAULT_TIMEOUT_MS = 10_000;

export class EvolutionApiError extends Error {
  constructor(message, { code = 'EVOLUTION_SEND_FAILED', status = null } = {}) {
    super(message);
    this.name = 'EvolutionApiError';
    this.code = code;
    this.status = status;
  }
}

function normalizeBaseUrl(value) {
  return typeof value === 'string' ? value.replace(/\/+$/, '') : '';
}

// Timeout: override explícito válido > env EVOLUTION_TIMEOUT_MS > default.
// Override presente mas inválido é erro de programação (falha cedo, no boot).
function resolveTimeoutMs(override) {
  if (override !== undefined && override !== null) {
    if (!Number.isFinite(override) || override <= 0) {
      throw new TypeError('timeoutMs do cliente Evolution deve ser um número positivo (ms).');
    }
    return override;
  }
  const raw = typeof process.env.EVOLUTION_TIMEOUT_MS === 'string' ? process.env.EVOLUTION_TIMEOUT_MS.trim() : '';
  if (/^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (parsed > 0) return parsed;
  }
  return DEFAULT_TIMEOUT_MS;
}

async function discardBody(response) {
  try {
    if (response && typeof response.text === 'function') await response.text();
  } catch {
    // Corpo do provedor é descartado: nunca logar nem propagar texto técnico.
  }
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cria o cliente Evolution com `fetch` e logger injetáveis (fronteiras de
 * teste). Aceita `apikey` (contrato T5) e o alias `apiKey` da referência.
 *
 * @param {{ baseUrl?: string, apikey?: string, apiKey?: string, instance?: string,
 *   timeoutMs?: number, fetchImpl?: Function, logger?: object }} [options]
 * @returns {{ sendMessage(number: string, text: string): Promise<object>,
 *   sendPresence(number: string, presence: string): Promise<boolean>,
 *   checkSession(): Promise<boolean> }}
 */
export function createEvolutionClient(options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl ?? process.env.EVOLUTION_API_URL);
  const apiKey = options.apikey ?? options.apiKey ?? process.env.EVOLUTION_API_KEY ?? '';
  const instance = options.instance ?? process.env.EVOLUTION_INSTANCE ?? '';
  const logger = options.logger ?? createLogger();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);

  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createEvolutionClient requer fetch global ou fetchImpl injetado.');
  }

  function instanceUrl(path) {
    return `${baseUrl}${path}/${encodeURIComponent(instance)}`;
  }

  function headers() {
    return { apikey: apiKey, 'Content-Type': 'application/json' };
  }

  async function sendMessage(number, text) {
    const destination = String(number ?? '').replace(/\D/g, '');
    if (!destination || typeof text !== 'string' || !text.trim()) {
      throw new EvolutionApiError('Destino ou texto inválido para envio pelo canal.', {
        code: 'EVOLUTION_SEND_INVALID',
        status: null,
      });
    }
    if (!baseUrl || !instance) {
      logger.error('envio_falhou', {
        servico: 'evolution',
        destino_mascarado: maskPhone(destination),
        instancia_mascarada: maskIdentifier(instance),
        status: null,
        erro_tipo: 'Error',
        motivo: 'configuracao_ausente',
      });
      throw new EvolutionApiError('Falha ao enviar mensagem pelo canal.', {
        code: 'EVOLUTION_SEND_FAILED',
        status: null,
      });
    }

    let lastStatus = null;
    let lastErrorType = null;
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        instanceUrl('/message/sendText'),
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ number: destination, text }),
        },
        timeoutMs,
      );
      lastStatus = response.status;
      await discardBody(response);
      if (response.ok) {
        return { delivered: true, status: response.status };
      }
      lastErrorType = 'HttpError';
    } catch (err) {
      lastStatus = null;
      lastErrorType = errorType(err);
    }

    logger.error('envio_falhou', {
      servico: 'evolution',
      destino_mascarado: maskPhone(destination),
      instancia_mascarada: maskIdentifier(instance),
      status: lastStatus,
      erro_tipo: lastErrorType ?? 'Error',
    });
    throw new EvolutionApiError('Falha ao enviar mensagem pelo canal.', {
      code: 'EVOLUTION_SEND_FAILED',
      status: lastStatus,
    });
  }

  async function sendPresence(number, presence) {
    const destination = String(number ?? '').replace(/\D/g, '');
    if (!destination || (presence !== 'composing' && presence !== 'paused') || !baseUrl || !instance) {
      logger.warn('presenca_indisponivel', {
        servico: 'evolution',
        sessao_mascarada: maskPhone(destination),
        erro_tipo: 'Error',
      });
      return false;
    }

    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        instanceUrl('/chat/sendPresence'),
        {
          method: 'POST',
          headers: headers(),
          // Evolution v2 exige `delay`: sem ele retorna 400. delay=0 pousa o
          // "digitando…" cedo sem atrasar o envio do texto.
          body: JSON.stringify({ number: destination, presence, delay: 0 }),
        },
        timeoutMs,
      );
      await discardBody(response);
      if (!response.ok) {
        logger.warn('presenca_indisponivel', {
          servico: 'evolution',
          sessao_mascarada: maskPhone(destination),
          erro_tipo: 'HttpError',
          status: response.status,
        });
        return false;
      }
      return true;
    } catch (err) {
      logger.warn('presenca_indisponivel', {
        servico: 'evolution',
        sessao_mascarada: maskPhone(destination),
        erro_tipo: errorType(err),
      });
      return false;
    }
  }

  async function checkSession() {
    if (!baseUrl || !instance) {
      logger.error('sessao_canal_erro', {
        servico: 'evolution',
        instancia_mascarada: maskIdentifier(instance),
        motivo: 'configuracao_ausente',
      });
      return false;
    }

    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        instanceUrl('/instance/connectionState'),
        { method: 'GET', headers: headers() },
        timeoutMs,
      );
      if (!response.ok) {
        await discardBody(response);
        logger.error('sessao_canal_erro', {
          servico: 'evolution',
          instancia_mascarada: maskIdentifier(instance),
          status: response.status,
        });
        return false;
      }

      let body = null;
      try {
        body = typeof response.json === 'function' ? await response.json() : null;
      } catch {
        body = null;
      }
      const state = body?.instance?.state ?? body?.state;
      if (state === 'open') return true;

      logger.error('sessao_canal_erro', {
        servico: 'evolution',
        instancia_mascarada: maskIdentifier(instance),
        estado: typeof state === 'string' ? state : null,
        status: response.status,
      });
      return false;
    } catch (err) {
      logger.error('sessao_canal_erro', {
        servico: 'evolution',
        instancia_mascarada: maskIdentifier(instance),
        erro_tipo: errorType(err),
      });
      return false;
    }
  }

  return { sendMessage, sendPresence, checkSession };
}
