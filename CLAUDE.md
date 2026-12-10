# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Project

Ollama GUI: a Vue 3 + TypeScript web UI for chatting with local LLMs through Ollama. Chats live in PostgreSQL behind a small API server (`server/`), with optional accounts; the browser also talks to Ollama.

## Commands

```bash
bun install
bun run dev:server   # API on :3001 (needs DATABASE_URL; see .env.example)
bun run dev          # Vite on :5173 (strictPort), proxies /api → Ollama :11434 and /_api → :3001
bun run dev --host   # also reachable from the LAN (UI and API through the proxy)
bun run lint         # ESLint
bun run test         # Vitest (MemoryChatStore + mocked fetch; set TEST_DATABASE_URL to also run server/*.test.ts)
bun run test:e2e     # Playwright on :5180 (+ API :3180, accounts on :5181) against a mocked Ollama and a throwaway Postgres (E2E_DATABASE_URL)
bun run user:create <name>   # add an account from the CLI (also user:password)
bun run test:coverage
bun run catalog:update  # refresh src/data/model-catalog.json from ollama.com (ollama-library-scraper)
bun run ci:local -W .github/workflows/ci.yml push   # run a GitHub workflow locally with act (.actrc)
bun run build        # vue-tsc -b + vite build → dist/
docker compose up -d # Ollama + Postgres + API + GUI; nginx proxies /api and /_api (see nginx/default.conf.template)
```

`VITE_NO_PROXY=true` disables the dev proxy. `VITE_OLLAMA_URL` sets the build-time default Ollama URL ("/" = same origin, used by the Docker image).

## Architecture

```
src/
  domain/        Pure, framework-free logic. Unit-tested.
    types.ts       Chat, MessageNode, Part, GenerationSettings, Preset
    thread.ts      Message tree → active path, siblings, branch switching
    parts.ts       Streaming event reducer (applyEvent), ThinkTagSplitter, legacy content parsing
    settings.ts    Layered settings resolution: global → model → chat
    format.ts      Locale resolution, relative time, bytes, date groups
    catalog.ts     Ollama library catalog: normalising scraper output, search ranking, popular models
    legacy.ts      v1/v2.0 flat chats → message tree (used by the legacy DB migration and JSON import)
  storage/       ChatStore interface; HttpChatStore (the API), MemoryChatStore (tests), api.ts fetch client,
                 queue.ts write-behind queue, plain() proxy unwrapping
  db/            Dexie schema, kept only to read old browser data for the one-time "copy to server" import
  ollama/        HTTP client (fetch + NDJSON), wire types, chat transport, model endpoints
  markdown/      Shared markdown-it instance, highlight.js (common languages), lazy KaTeX
  composables/   Module-level singleton state (no Pinia)
    useChats       Chat list, active chat, node cache per chat, CRUD, branching; saves go through the write queue
    useStorage     The write queue instance + sync state (also sets data-sync on <html>)
    useAccount     Session state (loading/signin/ready/offline), login, register, sign-out
    useLegacyImport  Copies chats from the old IndexedDB to the server, on request
    useGeneration  send / regenerate / edit / stop; one AbortController per chat; auto-title
    useModels      Model list, connection state, /api/show cache (capabilities), pulls, ps
    usePresets     Model and global generation defaults (`presets` table)
    useSettings    localStorage UI prefs (URL, theme, locale, markdown…), applyTheme
    useTransfer    JSON export/import (v2 format + v1 arrays), Markdown export
    useUi / useToasts / useConfirm   Overlay state, toasts, promise-based confirm dialog
  components/    account/, chat/, composer/, sidebar/, models/, settings/, ui/ (Modal on native <dialog>, Menu, Toggle…)
server/          Hono API on Node (runs .ts directly, no build step). All routes under /_api.
  app.ts           Middleware, auth gate, error mapping; routes/ has auth, chats+nodes, search/presets/maintenance
  auth.ts          scrypt hashing, hashed session tokens, rate limiter, first-account adoption
  queries.ts       SQL for chats/messages (every statement is scoped by user_id)
  migrations/      Numbered .sql files applied at startup under an advisory lock; never edit an applied one
  cli.ts           create-user / set-password
```

### Core model

- A **message** (`MessageNode`) has `parts[]` (text, reasoning, file, tool-call, error), modelled on Vercel AI SDK's UIMessage, and a `parentId`. A chat is a tree; `chat.activeLeafId` picks the visible path. Edit and regenerate add a sibling; `‹ n/m ›` switches leaves.
- **Generation** writes into the cached reactive node by id, never into "the active chat", so switching chats mid-stream is safe. Partial output is saved every ~500 ms and on stop or error.
- **Saving**: the UI changes memory first and queues the save (`storage/queue.ts`). Writes go out one at a time in first-queued order, a waiting write for the same key is replaced (so a streaming reply is one request per interval), and the closure reads the latest state when it runs. Offline (network error, 408/429/502/503/504) → retried with backoff, but a plain 500 is dropped with a toast, because retrying a deterministic failure would block every write behind it; 401 → paused until sign-in (kept for the same user, dropped for a different one). `createChat` is synchronous on purpose: generation moves its running slot in the same tick.
- **Accounts** are optional (`AUTH_ENABLED`). Off: everything belongs to one implicit user and no sign-in is shown. On: session cookie (HttpOnly, SameSite=Lax), every query scoped by `user_id`, and the first account adopts single-user history. nginx gates Ollama's `/api/` with `auth_request` against `/_api/auth/check`.
- **Thinking** uses Ollama's native `message.thinking`. `think` is only sent to models whose `/api/show` capabilities include `thinking`. Inline `<think>` tags in content are also split out (ThinkTagSplitter).
- **Images** are sent as `messages[].images` (base64 without the data-URL prefix). Text files are inlined into the content as fenced blocks.
- **Settings** resolve global → model → chat; empty fields inherit.

### Testing

- Client tests sit next to the code (`*.test.ts`) and run against `MemoryChatStore` (`setStore`) with a stubbed `fetch`; call `writes.flush()` before asserting on what was saved.
- `server/*.test.ts` need PostgreSQL: set `TEST_DATABASE_URL` (each suite uses its own throwaway schema); without it they are skipped. `server/contract.test.ts` runs the real browser-side storage code against the real API.
- `e2e/helpers.ts` mocks the Ollama API with `page.route`; `freshPage()` empties the server-side history first and `synced(page)` waits for saves (`data-sync="idle"`) before a reload. `manualStreams()` swaps `/api/chat` streaming for streams a test pushes chunk by chunk, so behaviour mid-reply can be tested: stop, reload, switching chats, deleting, dropped connections.

### CI

- `ci.yml`: lint, format check, unit tests (with a Postgres service, so server tests run) and build on every push and PR.
- `catalog.yml`: on demand only (no schedule; releases run `bun run catalog:update` locally), re-scrapes the Ollama library and opens or updates a `chore/model-catalog` PR when the data changed. Under act it prints the diff and PR text instead of pushing.
- `docker.yml`: publishes the web image and the `-server` image to GHCR on `v*` tags only (plus manual `workflow_dispatch`).
- `bun run ci:local` pulls the runner image with the Docker CLI and runs act with `--pull=false`; act's own registry login fails with some Docker keychain setups.

### Conventions

- New streaming behaviour: add a `ChatEvent` in `domain/parts.ts`, map it in `ollama/transport.ts`, render it in `components/chat/MessageItem.vue`.
- Schema changes: add a new `server/migrations/NNN_name.sql`; never edit one that has shipped. Don't touch the Dexie versions in `db/schema.ts` (they only read old browser data).
- Anything the user can change is saved with `writes.enqueue(key, run, group?)`, never by awaiting the API from a component. Use one key per thing (`node:put:<id>`), have `run` read current state, and pass the chat id as `group` so deleting the chat discards its pending writes.
- Request bodies go through `sanitize()` (in `readJson`): PostgreSQL can't store NUL or unpaired surrogates, so they are repaired, never rejected. Map new database failure modes in `app.ts`'s error handler (class 22 → 400, connection errors → 503) so the client knows whether to retry.
- New API routes: put them behind the `requireUser` middleware in `server/app.ts`, scope every query by `user_id`, and add a cross-user test in `server/api.test.ts`.
- Values sent to the API go through `plain()` when they come from reactive state.
- Use `confirmAction()` for destructive actions and `toast()` for feedback; never `alert` or `confirm`.
- Styling: Tailwind v4, CSS-first (`src/style.css`). Colors are CSS variables swapped by `.dark` on `<html>`; use the semantic tokens (`bg-panel`, `text-text-muted`, `border-border`…), not raw colors.
