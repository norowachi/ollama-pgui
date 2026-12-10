-- Speeds up substring search. Optional: without pg_trgm (or without permission to create it)
-- search still works, it just scans the user's messages.
do $$
begin
  create extension if not exists pg_trgm;
  create index if not exists messages_search_trgm on messages using gin (search_text gin_trgm_ops);
exception when others then
  raise notice 'pg_trgm unavailable (%), search will scan messages', sqlerrm;
end
$$;
