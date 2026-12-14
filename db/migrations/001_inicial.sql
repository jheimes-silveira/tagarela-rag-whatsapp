-- Migration 001 (inicial) — Tagarela RAG WhatsApp: base de conhecimento + memória de conversa.
-- Execução MANUAL no SQL Editor do Supabase (sem runner local na v1).
-- Idempotente: pode ser reexecutada sem erro nem duplicação.

create extension if not exists vector;

-- Base de conhecimento (RAG): trechos fictícios com embedding local 384
create table if not exists documents (
  id bigserial primary key,
  content text not null,
  embedding vector(384),
  created_at timestamptz not null default now()
);

-- Memória da conversa: últimas mensagens por sessão (consulta por session_id, created_at)
create table if not exists chat_history (
  id bigserial primary key,
  session_id text not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_chat_history_session_created
  on chat_history (session_id, created_at);

-- Conversa por sessão: perfil/assunto do menu e status do fluxo (upsert por session_id)
create table if not exists bot_conversations (
  id bigserial primary key,
  session_id text not null unique,
  profile text,
  subject text,
  status text not null default 'menu'
    check (status in ('menu', 'ativa', 'transferida', 'encerrada')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Transferências para atendimento humano (fila por status, created_at)
create table if not exists handoffs (
  id bigserial primary key,
  session_id text not null,
  reason text,
  context_summary text,
  status text not null default 'pendente'
    check (status in ('pendente', 'assumido', 'encerrado')),
  created_at timestamptz not null default now()
);
create index if not exists idx_handoffs_status_created
  on handoffs (status, created_at);

-- Anti-replay de eventos do canal: claim antes de processar (PK composta)
create table if not exists processed_events (
  source text not null,
  external_event_id text not null,
  processed_at timestamptz not null default now(),
  primary key (source, external_event_id)
);

-- Row Level Security (regime server-only): nenhuma policy permissiva é criada;
-- anon/authenticated ficam sem acesso via Data API e o backend usa service_role,
-- que contorna RLS. Habilitar novamente não lança erro (idempotente).
alter table documents enable row level security;
alter table chat_history enable row level security;
alter table bot_conversations enable row level security;
alter table handoffs enable row level security;
alter table processed_events enable row level security;

-- Busca vetorial por similaridade de cosseno respeitando o limite pedido.
-- Vetor de query com dimensão != 384 é rejeitado pelo pgvector (SQLSTATE 22000).
create or replace function match_documents(query_embedding vector(384), match_count int default 3)
returns table (id bigint, content text, similarity float)
language sql stable
as $$
  select
    documents.id,
    documents.content,
    1 - (documents.embedding <=> query_embedding) as similarity
  from documents
  where documents.embedding is not null
  order by documents.embedding <=> query_embedding
  limit match_count;
$$;
