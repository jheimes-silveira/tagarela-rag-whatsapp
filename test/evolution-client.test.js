import { describe, expect, it, vi } from 'vitest';
import { EvolutionApiError, createEvolutionClient } from '../src/evolutionClient.js';

// Suporte (sem CT próprio no JSON): contrato do cliente Evolution com
// fetch fake — fronteira externa única; todo o código do cliente roda real.
// INVARIANT: sendMessage monta URL/headers/corpo corretos e mapeia o
// destino para dígitos; falha vira erro tipado sem retry e sem vazar PII.

function criarLoggerFake() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function respostaFake({ ok = true, status = 200, jsonBody = {} } = {}) {
  return {
    ok,
    status,
    text: vi.fn(async () => JSON.stringify(jsonBody)),
    json: vi.fn(async () => jsonBody),
  };
}

function montarCliente({ fetchImpl, logger = criarLoggerFake(), timeoutMs } = {}) {
  const client = createEvolutionClient({
    baseUrl: 'http://localhost:8080/',
    apikey: 'chave-teste',
    instance: 'tagarela-teste',
    fetchImpl,
    logger,
    timeoutMs,
  });
  return { client, logger };
}

describe('evolutionClient — contrato de envio', () => {
  it('sendMessage faz POST /message/sendText/{instance} com apikey e corpo {number,text}, normalizando o destino para dígitos', async () => {
    const fetchImpl = vi.fn(async () => respostaFake({ status: 201 }));
    const { client } = montarCliente({ fetchImpl });

    const resultado = await client.sendMessage('+55 (11) 99999-8888', 'Resposta fictícia de teste.');

    expect(resultado).toEqual({ delivered: true, status: 201 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://localhost:8080/message/sendText/tagarela-teste');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual(expect.objectContaining({ apikey: 'chave-teste' }));
    expect(JSON.parse(init.body)).toEqual({
      number: '5511999998888',
      text: 'Resposta fictícia de teste.',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sendMessage com HTTP 500 rejeita EvolutionApiError tipado, sem retry e com log mascarado', async () => {
    const fetchImpl = vi.fn(async () => respostaFake({ ok: false, status: 500 }));
    const { client, logger } = montarCliente({ fetchImpl });

    await expect(client.sendMessage('5511999998888', 'texto fictício')).rejects.toBeInstanceOf(EvolutionApiError);
    await expect(client.sendMessage('5511999998888', 'texto fictício')).rejects.toEqual(
      expect.objectContaining({ code: 'EVOLUTION_SEND_FAILED', status: 500 }),
    );

    // Sem retry na v1: exatamente 1 tentativa por envio (2 envios => 2 fetches).
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const falha = logger.error.mock.calls.find(([evento]) => evento === 'envio_falhou');
    expect(falha).toBeDefined();
    expect(falha[1].destino_mascarado).toBe('***8888');
    expect(falha[1].status).toBe(500);
    const logsSerializados = JSON.stringify(logger.error.mock.calls);
    expect(logsSerializados).not.toContain('5511999998888');
    expect(logsSerializados).not.toContain('chave-teste');
    expect(logsSerializados).not.toContain('texto fictício');
  });

  it('sendMessage com destino ou texto inválido rejeita EVOLUTION_SEND_INVALID sem chamar fetch', async () => {
    const fetchImpl = vi.fn(async () => respostaFake());
    const { client } = montarCliente({ fetchImpl });

    await expect(client.sendMessage('', 'texto')).rejects.toEqual(
      expect.objectContaining({ code: 'EVOLUTION_SEND_INVALID' }),
    );
    await expect(client.sendMessage('5511999998888', '   ')).rejects.toEqual(
      expect.objectContaining({ code: 'EVOLUTION_SEND_INVALID' }),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sendMessage aborta no timeout configurado e rejeita o erro tipado (sem retry)', async () => {
    const fetchImpl = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      });
    }));
    const { client } = montarCliente({ fetchImpl, timeoutMs: 20 });

    await expect(client.sendMessage('5511999998888', 'texto fictício')).rejects.toBeInstanceOf(EvolutionApiError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('evolutionClient — presença e sessão (nunca lançam)', () => {
  it('sendPresence ok retorna true com POST /chat/sendPresence/{instance} e corpo {number,presence,delay}', async () => {
    const fetchImpl = vi.fn(async () => respostaFake());
    const { client } = montarCliente({ fetchImpl });

    await expect(client.sendPresence('5511999998888', 'composing')).resolves.toBe(true);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://localhost:8080/chat/sendPresence/tagarela-teste');
    expect(JSON.parse(init.body)).toEqual({
      number: '5511999998888',
      presence: 'composing',
      delay: 0,
    });
  });

  it('sendPresence com falha de rede retorna false sem lançar', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('rede fictícia indisponível'); });
    const { client, logger } = montarCliente({ fetchImpl });

    await expect(client.sendPresence('5511999998888', 'paused')).resolves.toBe(false);
    expect(logger.warn.mock.calls.some(([evento]) => evento === 'presenca_indisponivel')).toBe(true);
  });

  it('checkSession retorna true somente com estado open (GET connectionState com apikey)', async () => {
    const fetchImpl = vi.fn(async () => respostaFake({ jsonBody: { instance: { state: 'open' } } }));
    const { client } = montarCliente({ fetchImpl });

    await expect(client.checkSession()).resolves.toBe(true);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://localhost:8080/instance/connectionState/tagarela-teste');
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual(expect.objectContaining({ apikey: 'chave-teste' }));
  });

  it('checkSession retorna false com estado diferente de open e com falha de rede, sem lançar', async () => {
    const fechada = montarCliente({
      fetchImpl: vi.fn(async () => respostaFake({ jsonBody: { instance: { state: 'close' } } })),
    });
    await expect(fechada.client.checkSession()).resolves.toBe(false);

    const fora = montarCliente({
      fetchImpl: vi.fn(async () => { throw new Error('conexão recusada (fake)'); }),
    });
    await expect(fora.client.checkSession()).resolves.toBe(false);
  });
});
