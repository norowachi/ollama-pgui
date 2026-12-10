-- Users and sessions. With AUTH_ENABLED=false everything belongs to one implicit user.
create table users (
  id            uuid primary key default gen_random_uuid(),
  username      text not null,
  password_hash text,
  created_at    timestamptz not null default now()
);
create unique index users_username_key on users (lower(username));

create table sessions (
  token_hash text primary key,
  user_id    uuid not null references users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index sessions_user_idx on sessions (user_id);
create index sessions_expires_idx on sessions (expires_at);

-- A chat is a tree of messages; active_leaf_id picks the visible branch.
create table chats (
  id              uuid primary key,
  user_id         uuid not null references users (id) on delete cascade,
  title           text not null,
  model           text not null default '',
  created_at      timestamptz not null,
  updated_at      timestamptz not null,
  pinned          boolean not null default false,
  archived        boolean not null default false,
  active_leaf_id  uuid,
  settings        jsonb,
  title_generated boolean not null default false
);
create index chats_user_updated_idx on chats (user_id, updated_at desc);

create table messages (
  id          uuid primary key,
  chat_id     uuid not null references chats (id) on delete cascade,
  user_id     uuid not null references users (id) on delete cascade,
  parent_id   uuid,
  role        text not null check (role in ('user', 'assistant', 'system', 'tool')),
  status      text not null check (status in ('streaming', 'done', 'aborted', 'error')),
  parts       jsonb not null default '[]',
  meta        jsonb,
  -- Text parts concatenated; what full-text search looks at.
  search_text text not null default '',
  created_at  timestamptz not null,
  unique (chat_id, id),
  -- A parent must live in the same chat. Deferred so a batch can be inserted in any order,
  -- and deleting a message deletes its whole subtree.
  foreign key (chat_id, parent_id) references messages (chat_id, id)
    on delete cascade deferrable initially deferred
);
create index messages_chat_idx on messages (chat_id, created_at);
create index messages_user_streaming_idx on messages (user_id) where status = 'streaming';

-- Generation defaults per scope: '' is global, otherwise a model name.
create table presets (
  user_id  uuid not null references users (id) on delete cascade,
  scope    text not null,
  settings jsonb not null,
  primary key (user_id, scope)
);
