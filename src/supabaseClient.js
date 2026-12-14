import { createClient } from '@supabase/supabase-js';

// Fábrica única do cliente Supabase (tech_spec §7.1/§11.6).
// Usa somente a chave service_role, restrita ao servidor local
// (.env fora do repositório — nunca expor ao cliente).

/**
 * Cria um cliente Supabase server-only.
 *
 * @param {{ url?: string, key?: string }} [options] Credenciais explícitas;
 *   quando omitidas, usa SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY do ambiente.
 * @returns {import('@supabase/supabase-js').SupabaseClient}
 */
export function createSupabaseClient({ url, key } = {}) {
  const resolvedUrl = url ?? process.env.SUPABASE_URL;
  const resolvedKey = key ?? process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!resolvedUrl || !resolvedKey) {
    throw new Error(
      'Configuração ausente: SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY são obrigatórias no .env local (ver .env.example).',
    );
  }

  return createClient(resolvedUrl, resolvedKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
