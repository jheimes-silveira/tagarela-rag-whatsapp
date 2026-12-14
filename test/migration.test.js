import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// CT-001 (T1) — fronteira real: banco Postgres+pgvector.
// INVARIANT: Migration aplicada 2x cria vector(384) e match_documents retorna
//            similaridade 1 para vetor idêntico.
// OWNING_LAYER: service-integration (Real execution boundary: db)
// Setup (caminho legítimo, §6.6): PGlite efêmero vazio + migration 001 real.
// Se TEST_DATABASE_URL estiver definida, usa pg contra instância dedicada de
// teste — nunca compartilhada.
const TIMEOUT = 120_000;
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const migrationPath = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'db',
  'migrations',
  '001_inicial.sql',
);

let db;
let migrationSql;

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

const aplicarMigration = () => db.exec(migrationSql);

// Vetor de `dimensoes` dimensões com 1 na primeira posição e 0 nas demais.
function vetorUnitario(dimensoes) {
  return (
    '[' +
    Array.from({ length: dimensoes }, (_, j) => (j === 0 ? '1' : '0')).join(',') +
    ']'
  );
}

async function capturarErro(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('Esperava erro do banco, mas a operação foi concluída sem falha.');
}

beforeAll(async () => {
  migrationSql = await readFile(migrationPath, 'utf8');
}, TIMEOUT);

// Instância efêmera nova por teste: banco vazio nos moldes de §6.6, sem estado herdado.
beforeEach(async () => {
  db = await criarBanco();
}, TIMEOUT);

afterEach(async () => {
  await db.close();
});

describe('Migration 001 + match_documents (integração db)', () => {
  // CT-001 — incluindo o negative companion embutido (383 dims), conforme §6.6 da T1.
  it('CT-001 migration 001 idempotente em PGlite', async () => {
    // Aplica a migration 2x: a segunda aplicação não pode lançar erro (idempotente).
    await aplicarMigration();
    await aplicarMigration();

    // Doc fictícia com embedding unitário de 384 dimensões.
    const embedding384 = vetorUnitario(384);
    await db.query('insert into documents(content, embedding) values ($1, $2::vector)', [
      'trecho fictício de teste CT-001',
      embedding384,
    ]);

    // RPC com o vetor idêntico: exatamente 1 linha, similarity = 1, conteúdo da doc inserida.
    const { rows } = await db.query(
      'select id, content, similarity from match_documents($1::vector, 3)',
      [embedding384],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe('trecho fictício de teste CT-001');
    expect(rows[0].similarity).toBeCloseTo(1, 6);

    // Negative companion (CT-001 self): vetor com 383 dimensões é rejeitado
    // pelo pgvector ao ser convertido para vector(384).
    const erro = await capturarErro(
      db.query('select * from match_documents($1::vector(384), 3)', [vetorUnitario(383)]),
    );
    expect(erro).toBeInstanceOf(Error);
    expect(erro.message).toMatch(/expected 384 dimensions/);
  }, TIMEOUT);
});

// CT-013 (T7) — fronteira real: filesystem do repo versionado, sem mocks.
// INVARIANT: README referencia assets/logo.png e assets/fluxo-conversa.gif
//            antes da seção "Instalação", e os assets referenciados existem.
// OWNING_LAYER: unit (Real execution boundary: filesystem)
describe('Apresentação pública — README (CT-013)', () => {
  it('CT-013 README topo tem logo+GIF antes da instalação', async () => {
    const readme = await readFile(join(repoRoot, 'README.md'), 'utf8');

    const indiceLogo = readme.indexOf('assets/logo.png');
    const indiceGif = readme.indexOf('assets/fluxo-conversa.gif');
    const indiceInstalacao = readme.indexOf('Instalação');

    expect(indiceLogo).toBeGreaterThanOrEqual(0);
    expect(indiceGif).toBeGreaterThanOrEqual(0);
    expect(indiceInstalacao).toBeGreaterThanOrEqual(0);
    // Negative companion (self): se logo/GIF ficarem depois de "Instalação",
    // estas comparações falham — a ordem é a invariante CA-13.
    expect(indiceLogo).toBeLessThan(indiceInstalacao);
    expect(indiceGif).toBeLessThan(indiceInstalacao);

    // Os arquivos referenciados no topo precisam existir (sem imagem quebrada).
    for (const asset of ['assets/logo.png', 'assets/fluxo-conversa.gif']) {
      const info = await stat(join(repoRoot, asset));
      expect(info.size).toBeGreaterThan(0);
    }
  });
});

// CT-015 (T7) — fronteira real: filesystem do repo versionado, sem mocks.
// INVARIANT: arquivos versionados inspecionados contêm só placeholders e
//            dados fictícios — 0 segredo/telefone real, e o scanner detecta
//            fixtures sintéticas (count >= 1).
// OWNING_LAYER: unit (Real execution boundary: filesystem)
// .env real fica fora do escopo (gitignore); assets binários são revisados visualmente.
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /(?:\+55[\s-]?)?(?:\(\d{2}\)\s|\d{2}[\s-])9\d{4}-\d{4}\b/g,
  /(?:\+55[\s-]?)?(?:\(\d{2}\)\s|\d{2}[\s-])\d{4}-\d{4}\b/g,
];

function contarPadroesSecretos(texto) {
  return SECRET_PATTERNS.reduce(
    (total, pattern) =>
      total + (texto.match(new RegExp(pattern.source, 'g'))?.length ?? 0),
    0,
  );
}

describe('Apresentação pública — higiene de segredos (CT-015)', () => {
  it('CT-015 repo sem segredo/telefone real versionado', async () => {
    const knowledgeDir = join(repoRoot, 'db', 'knowledge');
    const knowledgeFiles = (await readdir(knowledgeDir))
      .filter((nome) => nome.endsWith('.md'))
      .sort()
      .map((nome) => join(knowledgeDir, nome));

    const versionados = [
      join(repoRoot, '.env.example'),
      join(repoRoot, 'README.md'),
      join(repoRoot, 'runbook.md'),
      ...knowledgeFiles,
    ];

    let totalMatches = 0;
    for (const caminho of versionados) {
      const conteudo = await readFile(caminho, 'utf8');
      totalMatches += contarPadroesSecretos(conteudo);
    }
    expect(totalMatches).toBe(0);

    // Negative companion (self): o mesmo scanner detecta fixture sintética.
    // Montadas por interpolação/join para o próprio arquivo de teste não
    // conter o literal escaneado.
    const fixtureSegredo = `sk-${'segredoSinteticoDeTeste123'}`;
    expect(contarPadroesSecretos(fixtureSegredo)).toBeGreaterThanOrEqual(1);

    // SUT_IS_CORRECT_BECAUSE: o scanner exige hífen entre prefixo e sufixo do
    // número; a fixture anterior unia as partes com espaço e nunca casaria.
    const fixtureTelefone = ['(11)', '98765-4321'].join(' ');
    expect(contarPadroesSecretos(fixtureTelefone)).toBeGreaterThanOrEqual(1);
  });
});
