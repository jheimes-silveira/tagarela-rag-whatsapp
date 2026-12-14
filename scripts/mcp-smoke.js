import 'dotenv/config';

// Smoke manual do cliente MCP opcional (`npm run mcp:smoke`):
// lista as tools do servidor configurado e, somente se MCP_DEMO_TOOL
// estiver definido (tool read-only declarada pelo operador), chama
// exatamente essa tool. Sem MCP_DEMO_TOOL, apenas lista e encerra —
// nunca chama uma tool só por ela existir na lista.
// Sem configuração (MCP_TRANSPORT/MCP_URL/MCP_COMMAND vazios no .env),
// explica as opções e sai 0 — o MCP é inativo por padrão e nunca quebra
// o núcleo RAG+LLM. Sem credenciais de loja: payloads fictícios.

import { createMcpClient } from '../src/services/mcpClient.js';

const client = createMcpClient();

if (!client.isConfigured()) {
  console.log('MCP NÃO configurado no .env.');
  console.log('Escolha um transporte:');
  console.log('  HTTP:  MCP_TRANSPORT=http MCP_URL=http://localhost:8080/mcp  (+ MCP_TOKEN, se o servidor exigir)');
  console.log('  stdio: MCP_TRANSPORT=stdio MCP_COMMAND="node caminho/do-servidor-mcp.mjs"');
  console.log('Opcional (conversa e smoke): MCP_DEMO_TOOL=<nome da tool read-only>');
  process.exit(0);
}

function resumo(valor, limite) {
  if (valor === null || valor === undefined) return 'null (indisponível — confira o servidor MCP e as credenciais)';
  const texto = typeof valor === 'string' ? valor : JSON.stringify(valor);
  return texto.length > limite ? `${texto.slice(0, limite)}…` : texto;
}

const tools = await client.listTools();
console.log(
  'Tools do servidor:',
  tools ? tools.map((t) => t.name).filter(Boolean).join(', ') || '(nenhuma)' : resumo(tools, 0),
);

const demoTool =
  typeof process.env.MCP_DEMO_TOOL === 'string' ? process.env.MCP_DEMO_TOOL.trim() : '';
if (demoTool) {
  const resultado = await client.callTool(demoTool, {});
  console.log(`${demoTool}:`, resumo(resultado, 500));
} else {
  console.log(
    'Nenhuma tool chamada (sem MCP_DEMO_TOOL): defina MCP_DEMO_TOOL=<tool read-only> para exercitar uma chamada.',
  );
}

await client.close().catch(() => {});
process.exit(tools ? 0 : 1);
