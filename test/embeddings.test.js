import { afterEach, describe, expect, it, vi } from 'vitest';

// CT-016 — INVARIANT: para texto não vazio, embedQuery/embedPassage devolvem
// vetor de exatamente 384 valores finitos com norma L2 ≈ 1 (tol. 1e-5),
// invocando o extractor com prefixo 'query: '/'passage: ', pooling 'mean' e
// normalize=true; texto vazio/só espaços nunca produz vetor.
// OWNING_LAYER: unit (Real execution boundary: none)
// Setup (caminho legítimo, §6.6): vi.doMock('@huggingface/transformers', factory)
// + vi.resetModules() antes de await import('../src/embeddings.js'), estado via
// vi.hoisted, afterEach doUnmock+resetModules — nenhum setter/export novo em
// produção. Fake: seed determinística não-unitária [2,0,...]; só normaliza se
// opts.normalize===true (remover normalize do SUT faz a norma ficar 2 e o
// teste falha — Gate 6).
const estado = vi.hoisted(() => ({
  chamadas: [],
  dimensoes: 384,
  primeiroValor: 2,
}));

function resetarEstado() {
  estado.chamadas = [];
  estado.dimensoes = 384;
  estado.primeiroValor = 2;
}

function instalarFakeDoPipeline() {
  vi.doMock('@huggingface/transformers', () => ({
    pipeline: async () => async (texto, opts) => {
      estado.chamadas.push([texto, opts]);
      const vetor = Array.from({ length: estado.dimensoes }, (_, i) =>
        i === 0 ? estado.primeiroValor : 0,
      );
      if (opts?.normalize === true) {
        const norma = Math.sqrt(vetor.reduce((soma, v) => soma + v * v, 0));
        for (let i = 0; i < vetor.length; i += 1) vetor[i] /= norma;
      }
      return { tolist: () => [vetor] };
    },
  }));
}

afterEach(() => {
  vi.doUnmock('@huggingface/transformers');
  vi.resetModules();
  resetarEstado();
});

describe('embeddings locais (CT-016)', () => {
  it('CT-016 embedQuery/embedPassage devolvem 384 finitos norma≈1 com prefixos e opts na fronteira', async () => {
    instalarFakeDoPipeline();
    const { embedQuery, embedPassage, EmptyTextError } =
      await import('../src/embeddings.js');

    const vetorQuery = await embedQuery('qual o horário da loja');
    const vetorPassage = await embedPassage('A loja abre às 9h');

    // Fronteira exata: prefixos literais + pooling/normalize.
    expect(estado.chamadas).toEqual([
      ['query: qual o horário da loja', { pooling: 'mean', normalize: true }],
      ['passage: A loja abre às 9h', { pooling: 'mean', normalize: true }],
    ]);

    // Vetor esperado re-derivado independentemente: seed [2,0,...] / ‖seed‖.
    const normaSeed = Math.sqrt(2 * 2);
    const esperado = Array.from({ length: 384 }, (_, i) =>
      i === 0 ? 2 / normaSeed : 0,
    );

    for (const vetor of [vetorQuery, vetorPassage]) {
      expect(vetor).toHaveLength(384);
      expect(vetor.every((v) => Number.isFinite(v))).toBe(true);
      const norma = Math.sqrt(vetor.reduce((soma, v) => soma + v * v, 0));
      expect(Math.abs(norma - 1)).toBeLessThan(1e-5);
      expect(vetor).toEqual(esperado);
    }

    // EmptyTextError existe como tipo exportado (usado no negativo abaixo).
    expect(typeof EmptyTextError).toBe('function');
  });

  it('CT-016 (negative self) texto vazio/só espaços lança EmptyTextError sem chamar o extractor', async () => {
    instalarFakeDoPipeline();
    const { embedQuery, embedPassage, EmptyTextError } =
      await import('../src/embeddings.js');

    await expect(embedQuery('   ')).rejects.toBeInstanceOf(EmptyTextError);
    await expect(embedPassage('')).rejects.toBeInstanceOf(EmptyTextError);
    // Nenhuma chamada nova ao extractor para texto vazio.
    expect(estado.chamadas).toEqual([]);
  });

  it('CT-016 (negative self) vetor de 383 dims do fake lança erro de dimensão esperado', async () => {
    estado.dimensoes = 383;
    instalarFakeDoPipeline();
    const { embedQuery } = await import('../src/embeddings.js');

    let erro = null;
    try {
      await embedQuery('qual o horário da loja');
    } catch (err) {
      erro = err;
    }
    expect(erro).toBeInstanceOf(Error);
    expect(erro.message).toBe(
      'Embedding inválido: esperado vetor de 384 dimensões finitas, recebido 383.',
    );
    expect(estado.chamadas).toEqual([
      ['query: qual o horário da loja', { pooling: 'mean', normalize: true }],
    ]);
  });
});
