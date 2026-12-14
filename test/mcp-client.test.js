import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createConversationService } from '../src/services/conversationService.js';
import { createHandoffService } from '../src/services/handoffService.js';
import { createIaService } from '../src/services/iaService.js';
import { createMcpClient } from '../src/services/mcpClient.js';
import { createMemoryService } from '../src/services/memoryService.js';

// CT-010 — INVARIANT: sem MCP_* configurado, isConfigured=false, callTool
// resolve null (nunca lança) e a conversa coberta sai idêntica à básica.
// CT-011 — INVARIANT: com MCP configurado e tool demo opt-in, o resultado
// entra no prompt como bloco delimitado não-confiável DEPOIS do chunk RAG,
// sem substituí-lo (1 envio grounded no chunk).
// CT-012 — INVARIANT: MCP que rejeita/timeout resolve null sem throw, a
// conversa coberta continua (1 envio grounded) e sai warn `mcp_indisponivel`
// mascarado (só o tipo do erro, sem mensagem/conteúdo).
// OWNING_LAYER: unit (boundary real: processo stdio fake em `extra` e no
// smoke; fakes só nas fronteiras injetadas — MCP, LLM, Supabase, canal).

const execFileAsync = promisify(execFile);
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_STDIO = join(TEST_DIR, 'fixtures', 'fake-mcp-stdio.mjs');
const SCRIPT_SMOKE = join(TEST_DIR, '..', 'scripts', 'mcp-smoke.js');

const SESSION_ID = '5511999998888';
const CHUNK_HORARIO = {
  id: 7,
  content: 'Atendimento fictício de segunda a sábado, das 9h-18h.',
  similarity: 0.9,
};
const PERGUNTA = 'quais horários?';

const ENV_CHAVES = ['MCP_TRANSPORT', 'MCP_URL', 'MCP_COMMAND', 'MCP_TOKEN', 'MCP_TIMEOUT_MS', 'MCP_DEMO_TOOL'];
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

function criarLoggerFake() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

// Supabase fake mínimo nos moldes do SDK (memory/handoff reais da T4 rodam
// sobre ele; padrão dos demais arquivos de teste do repo).
function criarSupabaseFake() {
  const stores = { bot_conversations: [], chat_history: [], handoffs: [] };
  let seq = 0;

  class Query {
    constructor(table) {
      this.table = table;
      this.mode = 'select';
      this.filters = [];
      this.orders = [];
      this.limitN = null;
      this.row = null;
    }
    select() { return this; }
    eq(col, val) { this.filters.push([col, val]); return this; }
    order(col, opts) { this.orders.push([col, opts?.ascending !== false]); return this; }
    limit(n) { this.limitN = n; return this; }
    insert(row) { this.mode = 'insert'; this.row = row; return this; }
    upsert(row) { this.mode = 'upsert'; this.row = row; return this; }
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
      const row = { id: (seq += 1), created_at: new Date().toISOString(), ...this.row };
      if (this.mode === 'upsert') {
        const existing = stores[this.table].find((r) => r.session_id === row.session_id);
        if (existing) {
          Object.assign(existing, row, { id: existing.id });
          return existing;
        }
      }
      stores[this.table].push(row);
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

  return { from: (table) => new Query(table), stores };
}

// Cliente LLM fake de fronteira (SDK `openai`): registra o request montado
// pelo iaService real e responde grounded no chunk fictício.
function criarClienteLlmFake() {
  const chamadas = [];
  return {
    chamadas,
    chat: {
      completions: {
        create: vi.fn(async (request) => {
          chamadas.push(request);
          return { choices: [{ message: { content: CHUNK_HORARIO.content } }] };
        }),
      },
    },
  };
}

function montarConversa({ mcpClient, mcpDemoTool } = {}) {
  const supa = criarSupabaseFake();
  const logger = criarLoggerFake();
  const memory = createMemoryService({ supabaseClient: supa, logger });
  const handoff = createHandoffService({ supabaseClient: supa, memory, logger });
  const llm = criarClienteLlmFake();
  const ia = createIaService({ openRouterClient: llm, groqClient: llm, logger });
  const envios = [];
  const deps = {
    knowledge: { search: vi.fn(async () => ({ chunks: [CHUNK_HORARIO], covered: true })) },
    ia,
    memory,
    handoff,
    sendMessage: vi.fn(async (sessionId, text) => {
      envios.push({ sessionId, text });
    }),
    logger,
  };
  if (mcpClient !== undefined) deps.mcpClient = mcpClient;
  if (mcpDemoTool !== undefined) deps.mcpDemoTool = mcpDemoTool;
  const service = createConversationService(deps);
  return { service, supa, logger, llm, envios };
}

function promptFinalLlm(llm) {
  return llm.chamadas[0].messages.at(-1).content;
}

// Fetch fake de fronteira HTTP do MCP: responde nos moldes JSON-RPC 2.0
// (JSON puro ou SSE) e registra método/headers de cada chamada.
function criarFetchHttpFake({ sse = false, toolError = false } = {}) {
  const chamadas = [];
  const fetchImpl = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    chamadas.push({ headers: init.headers, body });
    const jsonResponse = (payload, extraHeaders = {}) => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json', ...extraHeaders }),
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    });
    if (body.method === 'initialize') {
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-http', version: '0' },
          },
        },
        { 'mcp-session-id': 'sessao-fake-1' },
      );
    }
    if (body.method === 'notifications/initialized') {
      return {
        ok: true,
        status: 202,
        headers: new Headers(),
        json: async () => { throw new Error('notificação sem corpo (fake)'); },
        text: async () => '',
      };
    }
    if (body.method === 'tools/list') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools: [{ name: 'demo_info', description: 'Info demo (fake)' }] },
      });
    }
    if (body.method === 'tools/call') {
      const result = toolError
        ? { content: [{ type: 'text', text: 'falha fake da tool' }], isError: true }
        : { content: [{ type: 'text', text: 'DADO-MCP-DEMO' }] };
      const payload = { jsonrpc: '2.0', id: body.id, result };
      if (sse) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          json: async () => { throw new Error('SSE não é JSON puro (fake)'); },
          text: async () => `event: message\ndata: ${JSON.stringify(payload)}\n\n`,
        };
      }
      return jsonResponse(payload);
    }
    return jsonResponse({
      jsonrpc: '2.0',
      id: body.id,
      error: { code: -32601, message: 'método fake desconhecido' },
    });
  });
  return { fetchImpl, chamadas };
}

// spawnFn fake mínimo: filho em memória que responde JSON-RPC por linha.
// Prova o seam (sem shell) sem processo real; o processo real é o teste
// do fixture stdio logo abaixo.
function criarSpawnFake() {
  const chamadasSpawn = [];
  const spawnFn = vi.fn((command, args, opts) => {
    chamadasSpawn.push({ command, args, opts });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn(() => true);
    child.stdin.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line);
        if (request.method === 'notifications/initialized') continue;
        const result =
          request.method === 'initialize'
            ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake-spawn', version: '0' } }
            : request.method === 'tools/call'
              ? { content: [{ type: 'text', text: 'DADO-MCP-DEMO' }] }
              : { tools: [{ name: 'demo_info', description: 'Info demo (fake)' }] };
        child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
      }
    });
    return child;
  });
  return { spawnFn, chamadasSpawn };
}

describe('mcpClient + conversa — CT-010/CT-011/CT-012', () => {
  it('CT-010 MCP desligado: isConfigured=false, callTool=null e conversa idêntica à básica', async () => {
    const logger = criarLoggerFake();
    const client = createMcpClient({ transport: '', url: '', command: '', token: '', logger });
    const callToolSpy = vi.spyOn(client, 'callTool');
    const { service, llm, envios } = montarConversa({ mcpClient: client, mcpDemoTool: 'demo_info' });

    expect(client.isConfigured()).toBe(false);

    const resultado = await service.handleIncomingMessage({ sessionId: SESSION_ID, text: PERGUNTA });

    expect(resultado).toEqual({ received: true, action: 'resposta_ia' });
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(CHUNK_HORARIO.content);
    expect(envios[0].text).toContain('9h-18h');
    // Desconfigurado, a conversa nem chama a tool; o prompt é o básico.
    expect(callToolSpy).not.toHaveBeenCalled();
    expect(promptFinalLlm(llm)).toContain(CHUNK_HORARIO.content);
    expect(promptFinalLlm(llm)).not.toContain('CONTEXTO_MCP');

    await expect(client.callTool('demo_info')).resolves.toBeNull();
    await expect(client.listTools()).resolves.toBeNull();
  });

  it('CT-011 MCP disponível enriquece o prompt delimitado sem substituir o chunk RAG', async () => {
    const mcpClient = {
      isConfigured: vi.fn(() => true),
      callTool: vi.fn(async () => 'DADO-MCP-DEMO'),
    };
    const { service, llm, envios } = montarConversa({ mcpClient, mcpDemoTool: 'demo_info' });

    const resultado = await service.handleIncomingMessage({ sessionId: SESSION_ID, text: PERGUNTA });

    expect(resultado).toEqual({ received: true, action: 'resposta_ia' });
    expect(mcpClient.callTool).toHaveBeenCalledTimes(1);
    expect(mcpClient.callTool).toHaveBeenCalledWith('demo_info', {});
    const prompt = promptFinalLlm(llm);
    const idxChunk = prompt.indexOf(CHUNK_HORARIO.content);
    const idxMcp = prompt.indexOf('DADO-MCP-DEMO');
    expect(idxChunk).toBeGreaterThanOrEqual(0);
    expect(idxMcp).toBeGreaterThan(idxChunk);
    expect(prompt).toContain('<<<CONTEXTO_MCP_NAO_CONFIAVEL>>>');
    expect(prompt).toContain('<<<FIM_CONTEXTO_MCP_NAO_CONFIAVEL>>>');
    // Grounding preservado: o envio continua sendo o chunk, não o dado MCP.
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(CHUNK_HORARIO.content);
  });

  it('CT-012 MCP que rejeita resolve null sem throw, conversa grounded continua e warn é mascarado', async () => {
    const mcpClient = {
      isConfigured: vi.fn(() => true),
      callTool: vi.fn(async () => { throw new Error('timeout'); }),
    };
    const { service, logger, envios } = montarConversa({ mcpClient, mcpDemoTool: 'demo_info' });

    const resultado = await service.handleIncomingMessage({ sessionId: SESSION_ID, text: PERGUNTA });

    expect(resultado).toEqual({ received: true, action: 'resposta_ia' });
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(CHUNK_HORARIO.content);
    expect(envios[0].text).toContain('9h-18h');

    const warnMcp = logger.warn.mock.calls.find(([evento]) => evento === 'mcp_indisponivel');
    expect(warnMcp).toBeDefined();
    expect(warnMcp[1]).toMatchObject({ servico: 'conversationService', erroTipo: 'Error' });
    // Mascarado: nem a mensagem do erro ("timeout") nem o conteúdo vazam.
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('timeout');
    expect(JSON.stringify(warnMcp[1])).not.toContain(CHUNK_HORARIO.content);
  });

  it('extra: MCP_DEMO_TOOL por env (sem dep) também liga a chamada na conversa', async () => {
    process.env.MCP_DEMO_TOOL = 'demo_info';
    const mcpClient = {
      isConfigured: vi.fn(() => true),
      callTool: vi.fn(async () => 'DADO-MCP-DEMO'),
    };
    const { service, llm, envios } = montarConversa({ mcpClient });

    const resultado = await service.handleIncomingMessage({ sessionId: SESSION_ID, text: PERGUNTA });

    expect(resultado).toEqual({ received: true, action: 'resposta_ia' });
    expect(mcpClient.callTool).toHaveBeenCalledTimes(1);
    expect(mcpClient.callTool).toHaveBeenCalledWith('demo_info', {});
    expect(promptFinalLlm(llm)).toContain('DADO-MCP-DEMO');
    expect(envios).toHaveLength(1);
  });

  it('extra: sem MCP_DEMO_TOOL (default vazio) nenhuma tool é chamada na conversa', async () => {
    const mcpClient = {
      isConfigured: vi.fn(() => true),
      callTool: vi.fn(async () => 'DADO-MCP-DEMO'),
    };
    const { service, llm, envios } = montarConversa({ mcpClient });

    const resultado = await service.handleIncomingMessage({ sessionId: SESSION_ID, text: PERGUNTA });

    expect(resultado).toEqual({ received: true, action: 'resposta_ia' });
    expect(mcpClient.callTool).not.toHaveBeenCalled();
    expect(promptFinalLlm(llm)).not.toContain('CONTEXTO_MCP');
    expect(envios).toHaveLength(1);
    expect(envios[0].text).toBe(CHUNK_HORARIO.content);
  });
});

describe('mcpClient — transporte HTTP streamable (extra)', () => {
  it('handshake + tools/call com sessão e Bearer; texto vira string', async () => {
    const { fetchImpl, chamadas } = criarFetchHttpFake();
    const client = createMcpClient({
      transport: 'http',
      url: 'http://mcp.test/mcp',
      token: 'token-teste',
      fetchImpl,
      logger: criarLoggerFake(),
    });

    await expect(client.callTool('demo_info', { limite: 3 })).resolves.toBe('DADO-MCP-DEMO');

    expect(chamadas.map((c) => c.body.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
    ]);
    expect(chamadas[0].body.jsonrpc).toBe('2.0');
    expect(chamadas[0].headers.Authorization).toBe('Bearer token-teste');
    expect(chamadas[2].headers['Mcp-Session-Id']).toBe('sessao-fake-1');
    expect(chamadas[2].body.params).toEqual({ name: 'demo_info', arguments: { limite: 3 } });
    expect(chamadas[1].body.id).toBeUndefined();
  });

  it('resposta SSE (text/event-stream) é decodificada pelo id', async () => {
    const { fetchImpl } = criarFetchHttpFake({ sse: true });
    const client = createMcpClient({
      transport: 'http',
      url: 'http://mcp.test/mcp',
      fetchImpl,
      logger: criarLoggerFake(),
    });

    await expect(client.callTool('demo_info')).resolves.toBe('DADO-MCP-DEMO');
    await expect(client.listTools()).resolves.toEqual([
      { name: 'demo_info', description: 'Info demo (fake)' },
    ]);
  });

  it('tool com isError resolve null com warn mcp_indisponivel mascarado', async () => {
    const { fetchImpl } = criarFetchHttpFake({ toolError: true });
    const logger = criarLoggerFake();
    const client = createMcpClient({
      transport: 'http',
      url: 'http://mcp.test/mcp',
      fetchImpl,
      logger,
    });

    await expect(client.callTool('demo_info')).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      'mcp_indisponivel',
      expect.objectContaining({ servico: 'mcpClient', transporte: 'http', erroTipo: 'Error' }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('falha fake da tool');
  });

  it('timeout via AbortController resolve null sem lançar', async () => {
    const fetchImpl = vi.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted (fake)');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const logger = criarLoggerFake();
    const client = createMcpClient({
      transport: 'http',
      url: 'http://mcp.test/mcp',
      timeoutMs: 50,
      fetchImpl,
      logger,
    });

    await expect(client.callTool('demo_info')).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'mcp_indisponivel',
      expect.objectContaining({ servico: 'mcpClient', transporte: 'http', erroTipo: 'AbortError' }),
    );
  });
});

describe('mcpClient — transporte stdio (extra)', () => {
  it('spawnFn injetável recebe comando dividido por espaços e shell:false', async () => {
    const { spawnFn, chamadasSpawn } = criarSpawnFake();
    const client = createMcpClient({
      transport: 'stdio',
      command: 'node servidor-fake.mjs --flag valor',
      spawnFn,
      logger: criarLoggerFake(),
    });

    await expect(client.callTool('demo_info')).resolves.toBe('DADO-MCP-DEMO');

    expect(chamadasSpawn).toHaveLength(1);
    expect(chamadasSpawn[0].command).toBe('node');
    expect(chamadasSpawn[0].args).toEqual(['servidor-fake.mjs', '--flag', 'valor']);
    expect(chamadasSpawn[0].opts.shell).toBe(false);
    await client.close();
  });

  it('processo stdio real (fixture): listTools, texto, JSON parseado e erro viram string/objeto/null', async () => {
    const logger = criarLoggerFake();
    const client = createMcpClient({
      transport: 'stdio',
      command: `node ${FIXTURE_STDIO}`,
      timeoutMs: 10_000,
      logger,
    });
    try {
      expect(client.isConfigured()).toBe(true);
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['demo_info', 'demo_lista']);
      await expect(client.callTool('demo_info')).resolves.toBe('DADO-MCP-DEMO');
      await expect(client.callTool('demo_lista')).resolves.toEqual([
        { id: 1, nome: 'Item fictício', preco: '49.90' },
      ]);
      await expect(client.callTool('tool_inexistente_fake')).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        'mcp_indisponivel',
        expect.objectContaining({ servico: 'mcpClient', transporte: 'stdio' }),
      );
    } finally {
      await client.close();
    }
  });

  it('servidor stdio que nunca responde: timeout resolve null com warn (processo real)', async () => {
    const logger = criarLoggerFake();
    const client = createMcpClient({
      transport: 'stdio',
      command: `node ${FIXTURE_STDIO}`,
      timeoutMs: 150,
      logger,
    });
    try {
      await expect(client.callTool('hang')).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        'mcp_indisponivel',
        expect.objectContaining({ servico: 'mcpClient', transporte: 'stdio', erroTipo: 'Error' }),
      );
    } finally {
      await client.close();
    }
  });
});

describe('scripts/mcp-smoke.js (extra)', () => {
  it('sem configuração imprime o estado e sai 0', async () => {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT_SMOKE], {
      env: {
        ...process.env,
        MCP_TRANSPORT: '',
        MCP_URL: '',
        MCP_COMMAND: '',
        MCP_TOKEN: '',
        MCP_TIMEOUT_MS: '5000',
      },
    });
    expect(stdout).toContain('NÃO configurado');
  });

  // SUT_IS_CORRECT_BECAUSE: correção P1 (Gate 2, security) + T6 §3 — o
  // smoke só chama `callTool` da tool designada por MCP_DEMO_TOOL (read-only
  // declarada pelo operador); sem ela, apenas lista as tools e sai 0.
  it('com fake stdio e MCP_DEMO_TOOL lista as tools, chama só a designada e sai 0', async () => {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT_SMOKE], {
      env: {
        ...process.env,
        MCP_TRANSPORT: 'stdio',
        MCP_URL: '',
        // `node`, não process.execPath: MCP_COMMAND é dividido por espaços
        // (sem aspas), e o execPath pode conter espaços ("Program Files").
        MCP_COMMAND: `node ${FIXTURE_STDIO}`,
        MCP_TOKEN: '',
        MCP_TIMEOUT_MS: '10000',
        MCP_DEMO_TOOL: 'demo_info',
      },
    });
    expect(stdout).toContain('demo_info');
    expect(stdout).toContain('DADO-MCP-DEMO');
  });

  it('com fake stdio sem MCP_DEMO_TOOL só lista as tools, não chama nenhuma e sai 0', async () => {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT_SMOKE], {
      env: {
        ...process.env,
        MCP_TRANSPORT: 'stdio',
        MCP_URL: '',
        MCP_COMMAND: `node ${FIXTURE_STDIO}`,
        MCP_TOKEN: '',
        MCP_TIMEOUT_MS: '10000',
        MCP_DEMO_TOOL: '',
      },
    });
    expect(stdout).toContain('demo_info');
    expect(stdout).toContain('demo_lista');
    // Nenhuma tool chamada: o dado da chamada não pode aparecer na saída.
    expect(stdout).not.toContain('DADO-MCP-DEMO');
  });
});
