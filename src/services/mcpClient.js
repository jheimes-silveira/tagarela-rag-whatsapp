// Cliente MCP (Model Context Protocol) genérico e opcional (tech_spec
// §8/§10, T6) — generalização didática do desenho de referência
// (cattleya_cosmeticos/bot/src/services/nuvemshopMcpService.js), sem
// nenhum prefixo de loja: configuração só pelas envs `MCP_*`:
//   MCP_TRANSPORT  `http` | `stdio` (vazio infere de MCP_URL/MCP_COMMAND)
//   MCP_URL        endpoint HTTP streamable do servidor MCP
//   MCP_COMMAND    comando do servidor stdio, dividido por espaços
//   MCP_TOKEN      Bearer opcional do transporte HTTP
//   MCP_TIMEOUT_MS timeout por chamada (default 15_000)
// JSON-RPC 2.0, protocol `2024-11-05`: `initialize` +
// `notifications/initialized` uma única vez por transporte, depois
// `tools/list`/`tools/call`. HTTP streamable guarda a sessão no header
// `Mcp-Session-Id` e aceita resposta JSON ou SSE; stdio spawna o servidor
// como processo filho **sem shell** (`spawnFn` injetável p/ teste).
//
// Contrato defensivo (RN-05): NUNCA lança. Sem configuração válida ou com
// qualquer falha (rede, timeout, JSON-RPC error, parse, isError da tool),
// `listTools`/`callTool` resolvem `null` com warn `mcp_indisponivel`
// mascarado (só o tipo do erro — nunca mensagem, token ou conteúdo).
// Quem chama trata `null` como "sem enriquecimento" e segue o fluxo básico.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { createLogger, errorType } from '../logger.js';

const PROTOCOL_VERSION = '2024-11-05';
const CLIENT_INFO = { name: 'tagarela-rag-whatsapp', version: '1.0.0' };
const DEFAULT_TIMEOUT_MS = 15_000;

function envTrim(name) {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

// Opção explícita (mesmo vazia) tem precedência sobre o env — é o que
// permite desligar/testar sem depender do ambiente do processo.
function textoConfigurado(valorOpcao, nomeEnv) {
  if (typeof valorOpcao === 'string') return valorOpcao.trim();
  if (valorOpcao != null) return String(valorOpcao).trim();
  return envTrim(nomeEnv);
}

function parsePositiveInt(rawValue, defaultValue) {
  if (typeof rawValue === 'number' && Number.isInteger(rawValue) && rawValue > 0) return rawValue;
  if (typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim())) {
    const parsed = Number.parseInt(rawValue.trim(), 10);
    if (parsed > 0) return parsed;
  }
  return defaultValue;
}

// URL HTTP válida de verdade: sem isto, `isConfigured()` mentiria e a falha
// só apareceria na primeira chamada.
function enderecoHttpValido(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

// No Windows, shims de pacote como `npx` são `npx.cmd` (spawn sem shell
// exige o executável real); executáveis diretos como `node` ficam como
// estão, assim como caminhos absolutos e comandos já extensionados.
const WINDOWS_SHIM_COMMANDS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'bunx']);

function resolveWindowsCommand(command) {
  if (process.platform !== 'win32') return command;
  if (/[\\/]/.test(command) || /\.(exe|cmd|bat|com)$/i.test(command)) return command;
  return WINDOWS_SHIM_COMMANDS.has(command.toLowerCase()) ? `${command}.cmd` : command;
}

function splitCommand(commandLine) {
  // Suporte mínimo: separação por espaços, sem aspas (documentado no .env).
  const parts = commandLine.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  return { command: resolveWindowsCommand(parts[0]), args: parts.slice(1) };
}

function headerGet(response, name) {
  try {
    return response?.headers?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

// Resposta HTTP do MCP pode vir em JSON puro ou em SSE (linhas `data:`).
// Devolve o payload do JSON-RPC com id correspondente (ou o único).
async function readJsonRpcPayload(response, expectId) {
  const contentType = headerGet(response, 'content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const text = await response.text();
    let fallback = null;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data);
        fallback = parsed;
        if (expectId === undefined || parsed?.id === expectId) return parsed;
      } catch {
        // Linha SSE não-JSON: ignora.
      }
    }
    if (fallback) return fallback;
    throw new Error('Resposta SSE do MCP sem payload JSON-RPC.');
  }
  return response.json();
}

function unwrapJsonRpc(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('Resposta MCP inválida.');
  if (payload.error) {
    const message = payload.error.message || 'Erro JSON-RPC do MCP.';
    const err = new Error(message);
    if (payload.error.code !== undefined) err.code = payload.error.code;
    throw err;
  }
  return payload.result;
}

// Resultado de tools/call: `isError` vira exceção (capturada pelo chamador
// público → null + warn); `structuredContent` tem prioridade; senão, os
// textos são concatenados — JSON vira objeto, texto puro volta como string.
function parseToolResult(result) {
  if (!result || typeof result !== 'object') return null;
  if (Array.isArray(result.content)) {
    const firstText = result.content.find((c) => c && typeof c.text === 'string')?.text;
    if (result.isError) throw new Error(firstText || 'A tool MCP retornou erro.');
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const texts = (Array.isArray(result.content) ? result.content : [])
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text);
  if (texts.length === 0) return null;
  const joined = texts.join('\n').trim();
  if (!joined) return null;
  try {
    return JSON.parse(joined);
  } catch {
    return joined;
  }
}

/**
 * Cria o cliente MCP opcional. Opções têm precedência sobre as envs `MCP_*`.
 *
 * @param {{ transport?: string, url?: string, command?: string, token?: string,
 *   timeoutMs?: number|string, logger?: object, spawnFn?: Function,
 *   fetchImpl?: Function }} [options]
 * @returns {{ isConfigured(): boolean,
 *   listTools(): Promise<Array<{name: string|null, description: string|null}>|null>,
 *   callTool(name: string, args?: object): Promise<*|null>,
 *   close(): Promise<void> }}
 */
export function createMcpClient(options = {}) {
  const logger = options.logger ?? createLogger();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const spawnFn = options.spawnFn ?? spawn;
  const timeoutMs = parsePositiveInt(
    options.timeoutMs ?? envTrim('MCP_TIMEOUT_MS'),
    DEFAULT_TIMEOUT_MS,
  );

  const url = textoConfigurado(options.url, 'MCP_URL');
  const token = textoConfigurado(options.token, 'MCP_TOKEN');
  const commandLine = textoConfigurado(options.command, 'MCP_COMMAND');
  const declared = textoConfigurado(options.transport, 'MCP_TRANSPORT').toLowerCase();
  // Transporte declarado inválido não infere nada: cliente desligado.
  // Vazio infere da configuração presente (URL → http, comando → stdio).
  const transport =
    declared === 'http' || declared === 'stdio'
      ? declared
      : declared
        ? null
        : url
          ? 'http'
          : commandLine
            ? 'stdio'
            : null;

  const configuredHttp = transport === 'http' && enderecoHttpValido(url);
  const parsedCommand = transport === 'stdio' && commandLine ? splitCommand(commandLine) : null;
  const configuredStdio = transport === 'stdio' && Boolean(parsedCommand);
  const configured = configuredHttp || configuredStdio;

  function warnIndisponivel(err) {
    try {
      logger.warn('mcp_indisponivel', {
        servico: 'mcpClient',
        transporte: transport ?? 'nao_configurado',
        erroTipo: errorType(err),
      });
    } catch {
      // Log falho nunca quebra o chamador.
    }
  }

  // ---------- transporte HTTP (streamable) ----------
  let httpSessionId = null;
  let httpNextId = 1;

  async function httpPost(body, { expectId } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (httpSessionId) headers['Mcp-Session-Id'] = httpSessionId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const session = headerGet(response, 'mcp-session-id');
      if (session) httpSessionId = session;
      if (!response.ok) {
        const err = new Error(`HTTP ${response.status} do servidor MCP.`);
        err.status = response.status;
        throw err;
      }
      if (expectId === undefined) return null; // notificação: corpo ignorado
      return readJsonRpcPayload(response, expectId);
    } finally {
      clearTimeout(timer);
    }
  }

  async function httpRpc(method, params) {
    const id = httpNextId;
    httpNextId += 1;
    const payload = await httpPost(
      { jsonrpc: '2.0', id, method, params },
      { expectId: id },
    );
    return unwrapJsonRpc(payload);
  }

  // ---------- transporte stdio ----------
  let child = null;
  let stdioNextId = 1;
  const pending = new Map();

  function failAllPending(err) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function ensureChild() {
    if (child) return child;
    // Sem shell, sempre: o comando vem de env do operador, nunca da
    // conversa — e `shell:false` explícito impede qualquer interpretação
    // de shell sobre os argumentos.
    const spawned = spawnFn(parsedCommand.command, parsedCommand.args, {
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    child = spawned;
    const rl = createInterface({ input: spawned.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return; // linha de log do servidor no stdout: ignora
      }
      if (message?.id === undefined || !pending.has(message.id)) return;
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      try {
        entry.resolve(unwrapJsonRpc(message));
      } catch (err) {
        entry.reject(err);
      }
    });
    const onGone = (err) => {
      if (child !== spawned) return; // saída de um filho já substituído
      failAllPending(err instanceof Error ? err : new Error('Servidor MCP (stdio) encerrado.'));
      child = null;
    };
    spawned.on('error', onGone);
    spawned.on('exit', () => onGone(new Error('Servidor MCP (stdio) encerrado.')));
    // stderr do servidor nunca polui o stdout do bot: descarta.
    spawned.stderr?.on('data', () => {});
    return spawned;
  }

  function stdioSend(message) {
    ensureChild().stdin.write(`${JSON.stringify(message)}\n`);
  }

  function stdioRpc(method, params) {
    const id = stdioNextId;
    stdioNextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout (${timeoutMs}ms) aguardando ${method}.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        stdioSend({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async function stdioNotify(method, params) {
    stdioSend({ jsonrpc: '2.0', method, params });
  }

  // ---------- handshake (uma vez por transporte) ----------
  let initPromise = null;

  async function doInitialize() {
    const params = {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    };
    if (transport === 'http') {
      await httpRpc('initialize', params);
      await httpPost({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } else {
      await stdioRpc('initialize', params);
      await stdioNotify('notifications/initialized', {});
    }
  }

  function ensureInitialized() {
    if (!initPromise) {
      initPromise = doInitialize().catch((err) => {
        initPromise = null; // próxima chamada tenta de novo do zero
        httpSessionId = null;
        throw err;
      });
    }
    return initPromise;
  }

  async function rpc(method, params) {
    await ensureInitialized();
    return transport === 'http' ? httpRpc(method, params) : stdioRpc(method, params);
  }

  function isConfigured() {
    return configured;
  }

  // Descobre as tools do servidor (nome/descrição). Null se indisponível.
  async function listTools() {
    if (!configured) return null;
    try {
      const result = await rpc('tools/list', {});
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      return tools.map((tool) => ({
        name: tool?.name ?? null,
        description: tool?.description ?? null,
      }));
    } catch (err) {
      warnIndisponivel(err);
      return null;
    }
  }

  // Chamada genérica a uma tool do servidor. Null em qualquer falha.
  async function callTool(name, args = {}) {
    if (!configured || typeof name !== 'string' || !name.trim()) return null;
    try {
      const result = await rpc('tools/call', { name, arguments: args ?? {} });
      return parseToolResult(result);
    } catch (err) {
      warnIndisponivel(err);
      return null;
    }
  }

  // Encerra o filho stdio (smoke/testes/shutdown); no HTTP apenas limpa a
  // sessão. Chamadas seguintes reinicializam do zero, como na referência.
  async function close() {
    if (child) {
      const current = child;
      child = null;
      failAllPending(new Error('Servidor MCP (stdio) encerrado pelo cliente.'));
      try {
        current.kill();
      } catch {
        // Processo já morto: nada a fazer.
      }
    }
    initPromise = null;
    httpSessionId = null;
  }

  return { isConfigured, listTools, callTool, close };
}
