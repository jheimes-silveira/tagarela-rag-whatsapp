import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIaService,
  DEFAULT_GROQ_MODEL,
  DEFAULT_OPENROUTER_MODEL,
} from '../src/services/iaService.js';

// CT-002 — INVARIANT: sem OPENROUTER_MODEL/GROQ_MODEL no ambiente, o iaService
// envia exatamente os defaults gratuitos 'openrouter/free' (principal) e
// 'llama-3.3-70b-versatile' (reserva) aos provedores, sem exigir chave paga.
// OWNING_LAYER: unit (Real execution boundary: none) — fakes só na fronteira
// dos clientes LLM injetados; a asserção é sobre o request que o SUT monta.
// CT-003 — INVARIANT: OPENROUTER_MODEL alternativo é enviado literal ao
// provedor, com temperature 0.1, e a saída só é aceita se grounded nos chunks.
// CT-014 — INVARIANT: OpenRouter falhando e Groq falhando, a resposta degrada
// para o trecho pertinente (contém '9h-18h'), na ordem OpenRouter→Groq, e o
// logger registra warn event=ia_degradada só com o tipo do erro (sem conteúdo).

const CHUNK_HORARIO = {
  id: 1,
  content: 'Atendimento fictício de segunda a sábado, das 9h-18h.',
  similarity: 0.9,
};
const PERGUNTA = [{ role: 'user', content: 'Quais são os horários?' }];

const ENV_CHAVES = ['OPENROUTER_MODEL', 'GROQ_MODEL'];
const envOriginal = Object.fromEntries(ENV_CHAVES.map((k) => [k, process.env[k]]));

beforeEach(() => {
  for (const chave of ENV_CHAVES) delete process.env[chave];
});

afterEach(() => {
  for (const chave of ENV_CHAVES) {
    if (envOriginal[chave] === undefined) delete process.env[chave];
    else process.env[chave] = envOriginal[chave];
  }
});

// Fake de fronteira: cliente LLM nos moldes do SDK `openai`
// (chat.completions.create(request, options)). Registra cada request e a
// ordem das chamadas; nunca toca rede.
function criarClienteFake(nome, { resposta, erro, ordem }) {
  const chamadas = [];
  return {
    chamadas,
    chat: {
      completions: {
        create: vi.fn(async (request, options) => {
          chamadas.push({ request, options });
          ordem.push(nome);
          if (erro) throw erro;
          return { choices: [{ message: { content: resposta } }] };
        }),
      },
    },
  };
}

function criarLoggerFake() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe('iaService — cadeia OpenRouter→Groq (CT-002/CT-003/CT-014)', () => {
  it('CT-002 sem env de modelo usa exatamente openrouter/free e llama-3.3-70b-versatile', async () => {
    const ordem = [];
    const erroPrimario = new Error('timeout simulado do principal');
    const openRouterClient = criarClienteFake('openrouter', { erro: erroPrimario, ordem });
    const groqClient = criarClienteFake('groq', { resposta: CHUNK_HORARIO.content, ordem });
    const ia = createIaService({ openRouterClient, groqClient, logger: criarLoggerFake() });

    const resultado = await ia.answer({ chunks: [CHUNK_HORARIO], history: PERGUNTA });

    // Defaults literais exportados e, principalmente, enviados aos provedores.
    expect(DEFAULT_OPENROUTER_MODEL).toBe('openrouter/free');
    expect(DEFAULT_GROQ_MODEL).toBe('llama-3.3-70b-versatile');
    expect(openRouterClient.chamadas).toHaveLength(1);
    expect(openRouterClient.chamadas[0].request.model).toBe('openrouter/free');
    expect(groqClient.chamadas).toHaveLength(1);
    expect(groqClient.chamadas[0].request.model).toBe('llama-3.3-70b-versatile');
    // A reserva sustentou a resposta grounded; a principal ficou registrada
    // como tentativa anterior na ordem da cadeia.
    expect(resultado.provider).toBe('groq');
    expect(resultado.model).toBe('llama-3.3-70b-versatile');
    expect(resultado.text).toBe(CHUNK_HORARIO.content);
    expect(resultado.degraded).toBe(false);
    expect(ordem).toEqual(['openrouter', 'groq']);
  });

  it('CT-003 OPENROUTER_MODEL alternativo vai literal ao provedor com temperature 0.1', async () => {
    process.env.OPENROUTER_MODEL = 'mistralai/mistral-7b-instruct';
    const ordem = [];
    const openRouterClient = criarClienteFake('openrouter', {
      resposta: CHUNK_HORARIO.content,
      ordem,
    });
    const groqClient = criarClienteFake('groq', { resposta: CHUNK_HORARIO.content, ordem });
    const ia = createIaService({ openRouterClient, groqClient, logger: criarLoggerFake() });

    const resultado = await ia.answer({ chunks: [CHUNK_HORARIO], history: PERGUNTA });

    expect(openRouterClient.chamadas[0].request.model).toBe(
      'mistralai/mistral-7b-instruct',
    );
    expect(openRouterClient.chamadas[0].request.temperature).toBe(0.1);
    // Timeout por AbortController: o sinal viaja nas options da fronteira.
    expect(openRouterClient.chamadas[0].options.signal).toBeInstanceOf(AbortSignal);
    // Grounding estrito no prompt: system manda responder só dos trechos e o
    // user final carrega o chunk delimitado (nunca o provedor inventa o tema).
    const mensagens = openRouterClient.chamadas[0].request.messages;
    expect(mensagens[0].role).toBe('system');
    expect(mensagens[0].content).toContain('SOMENTE');
    expect(mensagens.at(-1).content).toContain(CHUNK_HORARIO.content);
    // Principal respondeu grounded: Groq não é acionado.
    expect(resultado.provider).toBe('openrouter');
    expect(resultado.model).toBe('mistralai/mistral-7b-instruct');
    expect(resultado.degraded).toBe(false);
    expect(groqClient.chamadas).toHaveLength(0);
  });

  it('CT-014 ambos os provedores falhando degradam para o trecho pertinente com warn ia_degradada', async () => {
    const ordem = [];
    const openRouterClient = criarClienteFake('openrouter', {
      erro: new Error('principal indisponível (fake)'),
      ordem,
    });
    const groqClient = criarClienteFake('groq', {
      erro: new Error('reserva indisponível (fake)'),
      ordem,
    });
    const logger = criarLoggerFake();
    const ia = createIaService({ openRouterClient, groqClient, logger });

    // Nunca lança para a conversa por falha de provedor: resolve degradado.
    const resultado = await ia.answer({ chunks: [CHUNK_HORARIO], history: PERGUNTA });

    expect(ordem).toEqual(['openrouter', 'groq']);
    expect(resultado.text).toContain('9h-18h');
    expect(resultado.degraded).toBe(true);
    const warnDegradada = logger.warn.mock.calls.find(([evento]) => evento === 'ia_degradada');
    expect(warnDegradada).toBeDefined();
    const [, campos] = warnDegradada;
    // Só o TIPO do erro, jamais conteúdo da conversa/chunk no log.
    expect(campos.motivoTipo).toBe('Error');
    expect(JSON.stringify(campos)).not.toContain('9h-18h');
  });

  it('extra: saída fora dos trechos é rejeitada (grounding) e a reserva grounded prevalece', async () => {
    const ordem = [];
    const openRouterClient = criarClienteFake('openrouter', {
      resposta: 'Preço promocional de R$ 999,00 somente hoje!',
      ordem,
    });
    const groqClient = criarClienteFake('groq', { resposta: CHUNK_HORARIO.content, ordem });
    const ia = createIaService({ openRouterClient, groqClient, logger: criarLoggerFake() });

    const resultado = await ia.answer({ chunks: [CHUNK_HORARIO], history: PERGUNTA });

    expect(resultado.provider).toBe('groq');
    expect(resultado.text).toBe(CHUNK_HORARIO.content);
    expect(resultado.text).not.toContain('R$ 999');
    expect(ordem).toEqual(['openrouter', 'groq']);
  });

  it('extra: mcpContext entra como bloco delimitado não-confiável depois dos trechos', async () => {
    const ordem = [];
    const openRouterClient = criarClienteFake('openrouter', {
      resposta: CHUNK_HORARIO.content,
      ordem,
    });
    const groqClient = criarClienteFake('groq', { resposta: CHUNK_HORARIO.content, ordem });
    const ia = createIaService({ openRouterClient, groqClient, logger: criarLoggerFake() });

    await ia.answer({
      chunks: [CHUNK_HORARIO],
      history: PERGUNTA,
      mcpContext: 'DADO-MCP-DEMO-NAO-CONFIAVEL',
    });

    const conteudoFinal = openRouterClient.chamadas[0].request.messages.at(-1).content;
    const idxTrechos = conteudoFinal.indexOf(CHUNK_HORARIO.content);
    const idxMcp = conteudoFinal.indexOf('DADO-MCP-DEMO-NAO-CONFIAVEL');
    expect(idxTrechos).toBeGreaterThanOrEqual(0);
    expect(idxMcp).toBeGreaterThan(idxTrechos);
    expect(conteudoFinal).toContain('<<<CONTEXTO_MCP_NAO_CONFIAVEL>>>');
    expect(conteudoFinal).toContain('<<<FIM_CONTEXTO_MCP_NAO_CONFIAVEL>>>');
  });

  it('extra: sem chunks não chama provedor nenhum e degrada honesto com warn ia_degradada', async () => {
    const ordem = [];
    const openRouterClient = criarClienteFake('openrouter', { resposta: 'x', ordem });
    const groqClient = criarClienteFake('groq', { resposta: 'x', ordem });
    const logger = criarLoggerFake();
    const ia = createIaService({ openRouterClient, groqClient, logger });

    const resultado = await ia.answer({ chunks: [], history: PERGUNTA });

    expect(openRouterClient.chamadas).toHaveLength(0);
    expect(groqClient.chamadas).toHaveLength(0);
    expect(resultado.degraded).toBe(true);
    expect(resultado.text).not.toContain('9h-18h');
    expect(logger.warn.mock.calls.some(([evento]) => evento === 'ia_degradada')).toBe(true);
  });
});
