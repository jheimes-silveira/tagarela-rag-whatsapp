import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { main } from '../scripts/ingest.js';
import {
  COVERAGE_THRESHOLD,
  KnowledgeServiceError,
  createKnowledgeService,
} from '../src/services/knowledgeService.js';

// CT-017 — INVARIANT: reexecutar a ingestão sobre corpus idêntico nunca cria
// segunda linha para trecho já presente: documents mantém exatamente 1 linha
// por trecho distinto, qualquer que seja o número de execuções; trecho novo
// insere somente ele (dedup não é supressão cega).
// OWNING_LAYER: service-integration (Real execution boundary: db)
// Setup (caminho legítimo, §6.6): PGlite efêmero com migration 001 real,
// corpus fictício em tmpdir, adapter Supabase fake sobre PGlite real (executa
// SELECT/INSERT reais e NÃO deduplica sozinho — a dedup é do SUT), embed fake
// determinístico de 384 dims via deps públicas. Sem precondição privilegiada.
// EXISTING_SUITE: test/migration.test.js (criarBanco PGlite imitado daqui).
const TIMEOUT = 120_000;
const migrationPath = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'db',
  'migrations',
  '001_inicial.sql',
);

let db;
let migrationSql;
let tmpDir;
let sequencialFixture = 0;

async function criarBanco() {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    const { default: pg } = await import('pg');
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    return {
      exec: (sql) => client.query(sql),
      query: (sql, params = []) => client.query(sql, params),
      close: () => client.end(),
    };
  }
  const [{ PGlite }, { vector }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('@electric-sql/pglite/vector'),
  ]);
  const pglite = new PGlite({ extensions: { vector } });
  await pglite.waitReady;
  return {
    exec: (sql) => pglite.exec(sql),
    query: (sql, params = []) => pglite.query(sql, params),
    close: () => pglite.close(),
  };
}

// Adapter mínimo do cliente Supabase sobre o PGlite real: apenas as operações
// que a ingestão usa (select.eq por content para dedup e insert). Não
// deduplica: se o SUT inserir duplicado, o banco grava duplicado e o teste
// detecta (Gate 6 — a asserção é sobre o estado real do DB).
function clienteDeTeste() {
  return {
    from(tabela) {
      if (tabela !== 'documents') {
        throw new Error(`tabela inesperada no teste de ingestão: ${tabela}`);
      }
      return {
        select: () => ({
          eq: async (coluna, valor) => {
            if (coluna !== 'content') {
              throw new Error(`coluna inesperada no eq de dedup: ${coluna}`);
            }
            try {
              const { rows } = await db.query(
                'select content from documents where content = $1',
                [valor],
              );
              return { data: rows, error: null };
            } catch (err) {
              return { data: null, error: err };
            }
          },
        }),
        insert: async (row) => {
          try {
            await db.query(
              'insert into documents(content, embedding) values ($1, $2::vector)',
              [row.content, row.embedding],
            );
            return { error: null };
          } catch (err) {
            return { error: err };
          }
        },
      };
    },
  };
}

// Embed fake determinístico na fronteira injetável: vetor unitário 384.
const embedFalso = async () =>
  Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));

async function escreverFixture(conteudo) {
  sequencialFixture += 1;
  const caminho = join(tmpDir, `fixture-${sequencialFixture}.md`);
  await writeFile(caminho, conteudo, 'utf8');
  return caminho;
}

async function contagens() {
  const { rows } = await db.query(
    'select count(*)::int as total, ' +
      'count(distinct content)::int as distintos, ' +
      'min(vector_dims(embedding))::int as min_dim, ' +
      'max(vector_dims(embedding))::int as max_dim ' +
      'from documents',
  );
  return rows[0];
}

async function contarConteudo(conteudo) {
  const { rows } = await db.query(
    'select count(*)::int as total from documents where content = $1',
    [conteudo],
  );
  return rows[0].total;
}

beforeAll(async () => {
  migrationSql = await readFile(migrationPath, 'utf8');
  tmpDir = await mkdtemp(join(tmpdir(), 'tagarela-ingest-'));
}, TIMEOUT);

beforeEach(async () => {
  db = await criarBanco();
  await db.exec(migrationSql);
}, TIMEOUT);

afterEach(async () => {
  process.exitCode = undefined;
  await db.close();
});

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('ingest idempotente (CT-017, integração db)', () => {
  it('CT-017 ingest idempotente não duplica trechos e trecho novo insere só ele', async () => {
    const trechoA = 'A loja abre às 9h e fecha às 18h, de segunda a sábado.';
    const trechoB = 'Aceitamos Pix, cartão de crédito e boleto.';
    const trechoC = 'O atendimento demo fictício responde nesta conversa de WhatsApp.';
    const deps = { client: clienteDeTeste(), embed: embedFalso };

    // 1ª execução: 2 trechos novos.
    const fixtureOriginal = await escreverFixture(`${trechoA}\n\n${trechoB}\n`);
    const relatorio1 = await main([fixtureOriginal], deps);
    expect(relatorio1).toEqual({ inseridos: 2, falhas: 0, duplicados: 0 });
    expect(await contagens()).toEqual(
      expect.objectContaining({ total: 2, distintos: 2, min_dim: 384, max_dim: 384 }),
    );

    // 2ª execução idêntica: dedup consulta content antes de inserir.
    const relatorio2 = await main([fixtureOriginal], deps);
    expect(relatorio2).toEqual({ inseridos: 0, falhas: 0, duplicados: 2 });
    expect(await contagens()).toEqual(
      expect.objectContaining({ total: 2, distintos: 2, min_dim: 384, max_dim: 384 }),
    );
    expect(await contarConteudo(trechoA)).toBe(1);
    expect(await contarConteudo(trechoB)).toBe(1);

    // Negative companion (CT-017 self): conteúdo novo não é suprimido —
    // a 3ª execução insere exatamente o trecho novo, sem duplicar os antigos.
    const fixtureComNovo = await escreverFixture(`${trechoA}\n\n${trechoC}\n`);
    const relatorio3 = await main([fixtureComNovo], deps);
    expect(relatorio3).toEqual({ inseridos: 1, falhas: 0, duplicados: 1 });
    expect(await contagens()).toEqual(
      expect.objectContaining({ total: 3, distintos: 3, min_dim: 384, max_dim: 384 }),
    );
    expect(await contarConteudo(trechoC)).toBe(1);
    expect(await contarConteudo(trechoA)).toBe(1);
    expect(await contarConteudo(trechoB)).toBe(1);
  }, TIMEOUT);
});

// Aceite §4 item 4 da T2 (search covered=false abaixo do limiar) não tem
// arquivo próprio em §5.1; os casos vivem neste segundo arquivo de teste da
// T2 usando apenas fronteiras injetáveis públicas (rpc/embed via deps).
describe('knowledgeService.search (aceite §4/§5.2 — limiar de cobertura)', () => {
  const embedQueryFalso = async () =>
    Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));

  function loggerFalso() {
    const chamadas = [];
    return {
      chamadas,
      warn: (event, fields) => chamadas.push([event, fields]),
      error: (event, fields) => chamadas.push([event, fields]),
      info: () => {},
      debug: () => {},
    };
  }

  it('covered=false quando a melhor similarity < COVERAGE_THRESHOLD (0.35), chunks ordenados desc', async () => {
    const chamadasRpc = [];
    const supabaseFalso = {
      rpc: async (nome, args) => {
        chamadasRpc.push([nome, args]);
        return {
          data: [
            { id: 2, content: 'trecho menos similar', similarity: 0.1 },
            { id: 1, content: 'trecho melhor', similarity: 0.2 },
          ],
          error: null,
        };
      },
    };
    const service = createKnowledgeService({
      supabaseClient: supabaseFalso,
      embedQuery: embedQueryFalso,
    });

    const resultado = await service.search('pergunta fictícia qualquer');

    expect(COVERAGE_THRESHOLD).toBe(0.35);
    // RPC na fronteira: nome literal, match_count default 3, vetor serializado.
    expect(chamadasRpc).toHaveLength(1);
    expect(chamadasRpc[0][0]).toBe('match_documents');
    expect(chamadasRpc[0][1].match_count).toBe(3);
    expect(chamadasRpc[0][1].query_embedding).toMatch(/^\[1,0,0(?:,0){381}\]$/);
    // Ordenação desc garantida pelo serviço mesmo com RPC fora de ordem.
    expect(resultado.chunks.map((c) => c.content)).toEqual([
      'trecho melhor',
      'trecho menos similar',
    ]);
    expect(resultado.covered).toBe(false);
  }, TIMEOUT);

  it('covered=true quando a melhor similarity >= limiar (e limiar customizado é respeitado)', async () => {
    const servicePadrao = createKnowledgeService({
      supabaseClient: {
        rpc: async () => ({
          data: [{ id: 1, content: 'trecho coberto', similarity: 0.9 }],
          error: null,
        }),
      },
      embedQuery: embedQueryFalso,
    });
    const coberto = await servicePadrao.search('qual o horário?');
    expect(coberto.covered).toBe(true);
    expect(coberto.chunks).toHaveLength(1);

    const serviceCustomizado = createKnowledgeService({
      supabaseClient: {
        rpc: async () => ({
          data: [{ id: 1, content: 'trecho parcial', similarity: 0.1 }],
          error: null,
        }),
      },
      embedQuery: embedQueryFalso,
      limiar: 0.05,
    });
    const parcial = await serviceCustomizado.search('e o Pix?');
    expect(parcial.covered).toBe(true);
  }, TIMEOUT);

  it('erro de RPC lança KnowledgeServiceError tipado (nunca inventa chunk) e loga só o tipo', async () => {
    const logger = loggerFalso();
    const service = createKnowledgeService({
      supabaseClient: {
        rpc: async () => ({
          data: null,
          error: new Error('falha fictícia de RPC com <conteudo-sigiloso>'),
        }),
      },
      embedQuery: embedQueryFalso,
      logger,
    });

    let erro = null;
    try {
      await service.search('pergunta fictícia sigilosa');
    } catch (err) {
      erro = err;
    }
    expect(erro).toBeInstanceOf(KnowledgeServiceError);
    expect(erro.name).toBe('KnowledgeServiceError');
    expect(erro.cause).toBeInstanceOf(Error);

    // Log de falha sem pergunta, sem conteúdo de trecho e sem mensagem do erro.
    expect(logger.chamadas).toHaveLength(1);
    expect(logger.chamadas[0][0]).toBe('conhecimento_indisponivel');
    expect(logger.chamadas[0][1]).toEqual(
      expect.objectContaining({ servico: 'knowledgeService', tipo: 'Error' }),
    );
    const logSerializado = JSON.stringify(logger.chamadas);
    expect(logSerializado).not.toContain('sigilosa');
    expect(logSerializado).not.toContain('conteudo-sigiloso');
  }, TIMEOUT);
});
