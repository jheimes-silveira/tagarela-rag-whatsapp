// Busca de conhecimento por similaridade (tech_spec §5.1/§5.2/§6.3, T2).
// embedQuery(pergunta) -> RPC match_documents no pgvector -> chunks ordenados
// por similaridade desc + flag `covered` (melhor similarity >= limiar).
// Sem cobertura, quem chama (conversationService, T4) responde com abstenção
// honesta sem chamar LLM — este serviço nunca inventa chunk nem mascara erro:
// falha de embedding/RPC lança KnowledgeServiceError tipado para o chamador
// degradar, preservando a causa original em `.cause`.

import { embedQuery as embedQueryPadrao } from '../embeddings.js';
import { createLogger, errorType } from '../logger.js';

// Limiar de cobertura calibrável (tech_spec §5.2): abaixo dele a melhor
// similaridade é considerada insuficiente para fundamentar resposta.
export const COVERAGE_THRESHOLD = 0.35;

// Erro tipado de busca: o chamador (T4) captura este tipo para degradar com
// honestidade (RN-08), sem depender de mensagens do SDK/banco. Nunca carrega
// conteúdo da pergunta nem dos trechos — só a causa, para log por errorType.
export class KnowledgeServiceError extends Error {
  constructor(cause) {
    super('Falha na busca de conhecimento (embedding/RPC match_documents).', { cause });
    this.name = 'KnowledgeServiceError';
  }
}

// Serializa o vetor no formato texto aceito pelo pgvector ("[0.1,0.2,...]").
// Vetores normalizados (embeddings.js) têm norma L2 ≈ 1, então o cosseno
// calculado pelo RPC é comparável entre query e passages.
export function formatVector(vector) {
  return `[${vector.join(',')}]`;
}

function normalizarErro(error) {
  if (error instanceof Error) return error;
  return new Error(String(error?.message ?? error));
}

/**
 * Cria o serviço de busca RAG com colaboradores injetáveis (fronteiras:
 * cliente Supabase e função de embedding — testáveis sem rede nem download).
 *
 * @param {{ supabaseClient: object, embedQuery?: Function, limiar?: number, logger?: object }} deps
 * @returns {{ search(query: string, options?: { matchCount?: number }): Promise<{ chunks: object[], covered: boolean }> }}
 */
export function createKnowledgeService({
  supabaseClient,
  embedQuery = embedQueryPadrao,
  limiar = COVERAGE_THRESHOLD,
  logger,
} = {}) {
  if (!supabaseClient || typeof supabaseClient.rpc !== 'function') {
    throw new TypeError(
      'createKnowledgeService requer supabaseClient com rpc() (ver createSupabaseClient em T1).',
    );
  }
  if (typeof embedQuery !== 'function') {
    throw new TypeError('createKnowledgeService requer embedQuery como função.');
  }
  if (!Number.isFinite(limiar) || limiar < 0 || limiar > 1) {
    throw new RangeError(
      'limiar de cobertura deve ser um número finito entre 0 e 1 (similaridade de cosseno).',
    );
  }
  const log = logger ?? createLogger();

  async function search(query, { matchCount = 3 } = {}) {
    if (!Number.isInteger(matchCount) || matchCount < 1) {
      throw new RangeError('matchCount deve ser um inteiro positivo.');
    }
    try {
      const embedding = await embedQuery(query);
      const { data, error } = await supabaseClient.rpc('match_documents', {
        query_embedding: formatVector(embedding),
        match_count: matchCount,
      });
      if (error) {
        throw normalizarErro(error);
      }

      // O RPC já ordena por distância de cosseno; reordenar aqui garante o
      // contrato "similaridade desc" mesmo se a fonte vier fora de ordem.
      const chunks = [...(data ?? [])].sort(
        (a, b) => Number(b.similarity) - Number(a.similarity),
      );
      const covered =
        chunks.length > 0 && Number(chunks[0].similarity) >= limiar;
      return { chunks, covered };
    } catch (err) {
      // Warn estruturado só com tipo do erro: nunca logar a pergunta, o
      // embedding ou o conteúdo dos trechos (tech_spec §10.3).
      log.warn('conhecimento_indisponivel', {
        servico: 'knowledgeService',
        tipo: errorType(err),
      });
      throw new KnowledgeServiceError(err);
    }
  }

  return { search };
}
