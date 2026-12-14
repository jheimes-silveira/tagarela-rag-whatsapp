// Servidor MCP fake via stdio — fixture dos testes do mcpClient (T6).
// JSON-RPC 2.0 por linha (protocol 2024-11-05): initialize, notifications/
// initialized (sem resposta), tools/list e tools/call mínimos e fictícios.
// A tool `hang` nunca responde de propósito: exercita o timeout do cliente
// contra um processo real (sem sleep no teste — quem espera é o timer).
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request;
  try {
    request = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = request;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-mcp-stdio', version: '0.0.1' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized') return; // notificação: sem resposta

  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          { name: 'demo_info', description: 'Informação de demonstração (fake)' },
          { name: 'demo_lista', description: 'Lista fictícia de demonstração (fake)' },
        ],
      },
    });
    return;
  }

  if (method === 'tools/call') {
    if (params?.name === 'hang') return; // nunca responde: timeout do cliente
    if (params?.name === 'demo_info') {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'DADO-MCP-DEMO' }] },
      });
      return;
    }
    if (params?.name === 'demo_lista') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify([{ id: 1, nome: 'Item fictício', preco: '49.90' }]),
            },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `tool fake desconhecida: ${params?.name}` }],
        isError: true,
      },
    });
    return;
  }

  if (id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Método fake não suportado: ${method}` },
    });
  }
});
