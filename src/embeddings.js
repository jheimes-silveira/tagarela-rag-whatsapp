// Embeddings locais multilíngues (tech_spec §5/§6.2/§12.2).
// Singleton por processo: o modelo é carregado 1x, com cache em disco
// (primeira carga pode baixar centenas de MB). Nenhuma API paga de embeddings.
// Dimensão fixa 384 — é o contrato com a coluna `vector(384)` do pgvector
// (migration 001): vetor com outra dimensão seria rejeitado pelo banco.
// Pooling médio + normalização L2 (norma ≈ 1): com norma 1, a distância de
// cosseno do pgvector (`<=>`) sobre os vetores vira produto escalar simples.

const MODEL_ID = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
const EMBEDDING_DIMENSIONS = 384;

// Erro tipado para entrada vazia: texto vazio/só espaços nunca vira um
// vetor "válido" silencioso; quem chama decide tratar como ausência de contexto.
export class EmptyTextError extends Error {
  constructor() {
    super('Texto vazio ou somente espaços não pode gerar embedding.');
    this.name = 'EmptyTextError';
  }
}

let extractorPromise = null;

// Carrega o extractor uma única vez por processo (import dinâmico: o pacote
// @huggingface/transformers só é tocado na primeira vetorização real, o que
// também permite mockar a fronteira da lib em teste sem baixar o modelo).
export function getEmbedder() {
  if (!extractorPromise) {
    const promise = (async () => {
      const { pipeline } = await import('@huggingface/transformers');
      const options = {
        // Cache local em ./.cache (gitignorada) ou no diretório indicado
        // por TRANSFORMERS_CACHE — nunca baixa o modelo a cada execução.
        cache_dir: process.env.TRANSFORMERS_CACHE || './.cache',
      };
      return pipeline('feature-extraction', MODEL_ID, options);
    })();
    extractorPromise = promise;
    // Falha de carga não condena o processo: limpa a promise rejeitada
    // (com guarda de identidade) para permitir nova tentativa na próxima
    // chamada. Carga bem-sucedida continua única por processo.
    promise.catch(() => {
      if (extractorPromise === promise) {
        extractorPromise = null;
      }
    });
  }
  return extractorPromise;
}

function validateText(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new EmptyTextError();
  }
  return text.trim();
}

async function embedWithPrefix(prefix, text) {
  // Validação antes de tocar o extractor/modelo: texto vazio falha rápido
  // e nunca dispara carga do modelo nem chamada ao pipeline.
  const clean = validateText(text);
  const extractor = await getEmbedder();
  const output = await extractor(`${prefix}${clean}`, {
    pooling: 'mean',
    normalize: true,
  });

  const rawVector = output?.tolist?.()?.[0];
  const vector = Array.isArray(rawVector) ? Array.from(rawVector, Number) : [];

  if (
    vector.length !== EMBEDDING_DIMENSIONS ||
    vector.some((value) => !Number.isFinite(value))
  ) {
    throw new Error(
      `Embedding inválido: esperado vetor de ${EMBEDDING_DIMENSIONS} dimensões finitas, recebido ${vector.length}.`,
    );
  }
  return vector;
}

// Vetoriza uma pergunta (prefixo "query: " — mesmo espaço vetorial do modelo,
// papel de consulta). Usado online, no caminho da conversa.
export function embedQuery(text) {
  return embedWithPrefix('query: ', text);
}

// Vetoriza um trecho da base (prefixo "passage: " — papel de documento).
// Usado só na ingestão offline; o par query/passage é o contrato de busca
// assimétrica do modelo multilingue.
export function embedPassage(text) {
  return embedWithPrefix('passage: ', text);
}
