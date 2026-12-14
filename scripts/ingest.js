import 'dotenv/config';

// CLI manual de ingestão (fora do caminho da conversa) — tech_spec §5/§7.4, T2.
// Uso: `node scripts/ingest.js [arquivos...]`; sem argumentos, ingere todos os
// .md de db/knowledge/. Cada bloco separado por linha em branco é 1 trecho:
// gera embedPassage e insere em documents via cliente Supabase.
// Idempotência (CA-01/tech_spec §7.4): antes de inserir, consulta por
// `content` normalizado — trecho já presente é pulado (contado como
// duplicado), trecho novo é inserido exatamente 1x. A tabela `documents` da
// migration 001 não tem coluna `hash`, então a dedup é na aplicação por
// content consultado (sem migration extra); falha em 1 trecho não aborta o lote.

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { embedPassage } from '../src/embeddings.js';
import { errorType } from '../src/logger.js';
import { formatVector } from '../src/services/knowledgeService.js';
import { createSupabaseClient } from '../src/supabaseClient.js';

const KNOWLEDGE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'db',
  'knowledge',
);

// Divide o markdown em trechos: blocos separados por linha(s) em branco.
// Linhas internas de um bloco são unidas com um espaço (e demais espaços
// colapsados); blocos vazios são ignorados. É esta forma normalizada que é
// gravada em documents.content e comparada na dedup.
export function extractChunks(markdown) {
  return markdown
    .split(/\n\s*\n/)
    .map((bloco) => bloco.replace(/\s+/g, ' ').trim())
    .filter((bloco) => bloco !== '');
}

async function arquivosPadraoDeConhecimento() {
  const nomes = (await readdir(KNOWLEDGE_DIR))
    .filter((nome) => nome.endsWith('.md'))
    .sort();
  return nomes.map((nome) => join(KNOWLEDGE_DIR, nome));
}

function normalizarErro(error) {
  if (error instanceof Error) return error;
  return new Error(String(error?.message ?? error));
}

// Cliente real só é criado quando necessário (nunca no import): testes
// injetam `client`/`supabaseClient` fake sobre banco real sem .env.
function resolverCliente(deps) {
  const client = deps.client ?? deps.supabaseClient;
  return client ?? createSupabaseClient();
}

// Insere trecho a trecho com dedup por content consultado antes do insert.
// Retorna contadores { inseridos, falhas, duplicados } — duplicados são os
// trechos já presentes (pulados sem embed/insert), falhas os que erro de
// embed ou de banco; falha isolada nunca aborta o lote nem loga o texto.
export async function ingestChunks(trechos, deps = {}) {
  const embed = deps.embed ?? embedPassage;
  let inseridos = 0;
  let falhas = 0;
  let duplicados = 0;
  let client = null;

  for (const [index, trecho] of trechos.entries()) {
    try {
      if (typeof trecho !== 'string' || trecho.replace(/\s+/g, ' ').trim() === '') {
        throw new Error('trecho vazio ou não textual não pode ser ingerido');
      }
      const conteudo = trecho.replace(/\s+/g, ' ').trim();
      client ??= resolverCliente(deps);

      // Dedup antes de vetorizar/inserir: consultar existência por content
      // exato na base torna reexecuções sobre o mesmo corpus um no-op.
      const { data: existentes, error: erroConsulta } = await client
        .from('documents')
        .select('content')
        .eq('content', conteudo);
      if (erroConsulta) {
        throw normalizarErro(erroConsulta);
      }
      if (existentes && existentes.length > 0) {
        duplicados += 1;
        continue;
      }

      const embedding = await embed(conteudo);
      const { error } = await client
        .from('documents')
        .insert({ content: conteudo, embedding: formatVector(embedding) });
      if (error) {
        throw normalizarErro(error);
      }
      inseridos += 1;
    } catch (err) {
      falhas += 1;
      // Diagnóstico por falha: índice e tipo do erro — nunca o texto do
      // trecho nem a mensagem bruta (tech_spec §10.3: só errorType).
      console.error(
        `ingestao_trecho_falhou indice=${index} tipo=${errorType(err)}`,
      );
    }
  }

  return { inseridos, falhas, duplicados };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const arquivos = argv.length > 0 ? argv : await arquivosPadraoDeConhecimento();
  const total = { inseridos: 0, falhas: 0, duplicados: 0 };

  for (const caminho of arquivos) {
    const conteudo = await readFile(caminho, 'utf8');
    const relatorio = await ingestChunks(extractChunks(conteudo), deps);
    total.inseridos += relatorio.inseridos;
    total.falhas += relatorio.falhas;
    total.duplicados += relatorio.duplicados;
  }

  console.log(
    `ingestao_concluida inseridos=${total.inseridos} falhas=${total.falhas} duplicados=${total.duplicados}`,
  );
  if (total.falhas > 0) {
    process.exitCode = 1;
  }
  return total;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error('Erro fatal na ingestão:', errorType(err));
    process.exitCode = 1;
  });
}
