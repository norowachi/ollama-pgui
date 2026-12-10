<p align="center">
  <img src=".github/header.png" alt="Ollama GUI showing a chat with a thinking model, a highlighted Go code block and the chat list grouped by date">
</p>

<h1 align="center">Ollama GUI</h1>
<p align="center">A web interface for chatting with local models through Ollama.</p>

<p align="center">
  <a href="https://ollama.com"><img src="https://img.shields.io/badge/Powered%20by-Ollama-blue?style=flat-square" alt="Powered by Ollama"></a>
  <a href="https://github.com/HelgeSverre/ollama-gui/blob/main/LICENSE.md"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="MIT License"></a>
  <a href="https://ollama-gui.vercel.app"><img src="https://img.shields.io/badge/Demo-Live-success?style=flat-square" alt="Live Demo"></a>
  <a href="https://github.com/HelgeSverre/ollama-gui/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/HelgeSverre/ollama-gui/ci.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/HelgeSverre/ollama-gui/releases/latest"><img src="https://img.shields.io/github/v/release/HelgeSverre/ollama-gui?style=flat-square" alt="Latest release"></a>
</p>

Ollama GUI is a single-page app that talks to the Ollama API from your browser. Chats are stored in **PostgreSQL** by a small API server that ships with the app, so your history is the same in every browser and on every device, and survives clearing site data. Accounts are optional: leave them off for a private single-user setup, or turn them on to share one server between several people.

## Features

- **Chat:** streaming replies that you can stop, regenerate or edit. Edits and regenerations are kept as versions you can switch between, and any reply can be branched into a new chat.
- **Thinking models** such as qwen3, deepseek-r1 and gpt-oss: the reasoning is shown in a collapsible block, and you can turn thinking on or off (or set the effort level for gpt-oss).
- **Attachments:** images for vision models (llava, gemma3), and text or code files, which are added to the message.
- **Models:** search the Ollama library as you type and pick a size, then pull with progress. Also delete, inspect capabilities and context length, and unload models from memory.
- **Settings:** system prompt and generation parameters (temperature, `num_ctx`, `top_p`, seed and others), set globally, per model or per chat.
- **Persistent history:** stored in PostgreSQL, saved as you go (even while a reply streams), and kept in a queue and retried if the server is briefly unreachable.
- **Accounts (optional):** sign-in with a username and password, private history per user, sessions that can be revoked, and sign-up that can be closed.
- **History:** chats grouped by date, with pinning, archiving, renaming, generated titles and full-text search done by the database (⌘K).
- **Markdown** with syntax highlighting and math (KaTeX).
- **Appearance:** light and dark themes; dates and numbers follow your locale or a format you pick.
- **Import and export:** all chats as JSON, or a single chat as Markdown.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `⌘/Ctrl K` | Search chats and messages, run commands |
| `⌘/Ctrl ⇧ O` | New chat |
| `⌘/Ctrl ⇧ ⌫` | Delete the current chat |
| `Enter` / `⇧ Enter` | Send / new line |
| `Esc` | Stop generating |
| `↑` (in an empty message box) | Edit your last message |

## Getting started

You need [Ollama](https://ollama.com/download) running, [PostgreSQL](https://www.postgresql.org/) 14 or newer, plus [Bun](https://bun.sh) and Node.js 22.18 or newer (the server runs its TypeScript directly).

```bash
ollama pull llama3.2      # any model works; you can also pull from the app
ollama serve

createdb ollama_gui       # or any empty database

git clone https://github.com/HelgeSverre/ollama-gui.git
cd ollama-gui
bun install
cp .env.example .env      # set DATABASE_URL
bun run dev:server        # API on :3001, reads .env, creates its tables on first start
bun run dev               # http://localhost:5173 (second terminal)
```

The dev server forwards `/api` to Ollama (`http://localhost:11434`, so Ollama needs no CORS configuration) and `/_api` to the history server. With `bun run dev --host`, other devices on your network can use the app as well. To use an Ollama instance elsewhere, set its URL under Settings → Connection, or start the dev server with `VITE_NO_PROXY=true`.

Open the app in more than one tab and each keeps its own copy of the chats it has loaded: a change made in one tab shows in another after a reload.

Plain HTTP LAN access supports chatting, history, imports, exports and copying text. Gravatar avatars and service-worker offline caching require a secure context (HTTPS or localhost). Copying uses a legacy browser fallback on HTTP; if the browser blocks it, select and copy the text manually. HTTP does not encrypt your messages or passwords, so **use HTTPS whenever accounts are on** and the server isn't just you on localhost.

### Where chats are stored

In the `chats`, `messages` and `presets` tables of the database `DATABASE_URL` points at; the server applies its own migrations (`server/migrations/`) on startup, so there is nothing to set up by hand. Back it up like any PostgreSQL database (`pg_dump`). Settings → Data can also export all chats as JSON and import them again.

**Coming from an earlier version?** Chats used to live in the browser's IndexedDB. They are left in place, and Settings → Data shows a **Copy to server** button when it finds some. Chats that were copied are remembered, so it is safe to run again after an interruption: only what is missing is copied.

### Accounts

Off by default: everyone who can reach the server shares one history, which suits localhost or a trusted network. To turn accounts on, set in `.env`:

```bash
AUTH_ENABLED=true
ALLOW_REGISTRATION=true   # anyone who can reach the server may create an account
```

- **The first account adopts the existing history**, so switching accounts on doesn't strand what you already have. Later accounts start empty and can't see each other's chats.
- **To keep the server closed**, create your account, then set `ALLOW_REGISTRATION=false` and add people yourself: `bun run user:create alice` (reads the password from a hidden prompt, `PASSWORD`, or stdin). `bun run user:password alice` resets one and signs that user out everywhere.
- Passwords are hashed with scrypt. Sessions are random tokens in an HttpOnly, SameSite=Lax cookie (30 days, `SESSION_TTL_DAYS`); only a hash of the token is stored, so a database leak doesn't hand out sessions. Repeated failed sign-ins are rate limited. Behind a reverse proxy, set `TRUST_PROXY=true` so the limit sees real client addresses.
- In Docker, nginx also requires a session for Ollama's `/api/`, so accounts protect your GPU as well as your history.
- **Behind another reverse proxy that terminates TLS**, set `COOKIE_SECURE=true` on the API. Otherwise the cookie is only marked Secure when the request that reaches the API looks like HTTPS, and inside the Docker network it doesn't. Sign-in attempts are also rate limited per client address, so make sure the proxy chain passes real addresses (`TRUST_PROXY=true`); if every user appears to come from the proxy's address, they share one limit.
- Turning `AUTH_ENABLED` back off doesn't delete anything, but the app then shows the single-user history, which no longer includes what accounts created. Turn it back on to see those again.
- There is no password change or account deletion in the app yet: use `bun run user:password <name>` to reset a password, and delete a row from `users` (its chats go with it) to remove an account.

### Configuration

| Variable             | Default | Meaning                                                          |
| -------------------- | ------- | ---------------------------------------------------------------- |
| `DATABASE_URL`       | —       | PostgreSQL connection string (required)                          |
| `PORT`               | `3001`  | API port                                                         |
| `AUTH_ENABLED`       | `false` | Require sign-in; each user gets private history                  |
| `ALLOW_REGISTRATION` | `true`  | With accounts on, allow self-service sign-up                     |
| `SESSION_TTL_DAYS`   | `30`    | How long a sign-in lasts (extended while you keep using it)      |
| `COOKIE_SECURE`      | `auto`  | `auto` sets the Secure flag over HTTPS; `true`/`false` to force  |
| `TRUST_PROXY`        | `false` | Read client IPs from `X-Forwarded-For` (only behind a proxy)    |
| `MAX_BODY_MB`        | `64`    | Largest request the API accepts (imports, big attachments)       |

### Hosted version

The [hosted version](https://ollama-gui.vercel.app) runs in your browser and connects to your local Ollama. Allow its origin when starting Ollama:

```bash
OLLAMA_ORIGINS=https://ollama-gui.vercel.app ollama serve
```

If you use the Ollama desktop app on macOS instead, set the variable for apps and restart Ollama:

```bash
launchctl setenv OLLAMA_ORIGINS "https://ollama-gui.vercel.app"
```

Chrome and Edge also ask whether the site may access devices on your local network. Choose Allow. If you dismissed it, re-enable "Local network access" in the site settings next to the address bar.

### Docker

Three containers: the GUI (nginx), the history API, and PostgreSQL. nginx serves the app and proxies `/api` to Ollama and `/_api` to the API, so the browser only talks to one origin and `OLLAMA_ORIGINS` isn't needed.

```bash
# Ollama, PostgreSQL, the API and the GUI together, at http://localhost:8080
docker compose up -d

# The same with accounts on and a real database password
POSTGRES_PASSWORD=change-me AUTH_ENABLED=true docker compose up -d
docker compose exec server node server/cli.ts create-user alice   # then ALLOW_REGISTRATION=false if you like
```

To run the GUI image on its own, point it at an API and Ollama:

```bash
docker run -d -p 8080:80 --add-host=host.docker.internal:host-gateway \
  -e API_URL=http://my-api:3001 ghcr.io/helgesverre/ollama-gui
```

`OLLAMA_URL` sets where nginx forwards Ollama requests (default `http://host.docker.internal:11434`) and `API_URL` where it forwards `/_api` (default `http://server:3001`). The API image is `ghcr.io/helgesverre/ollama-gui-server` and takes the variables above. Images are published for amd64 and arm64; tags follow releases (`latest`, `2.0.0`, `2.0`). To build your own, run `docker build --target web -t ollama-gui .` (and `--target server` for the API). In `compose.yml`, uncomment the `deploy` block to give Ollama GPU access. Models are stored in `./ollama_data` and chats in the `pgdata` volume.

## Deploying

`bun run build` type-checks and writes a static site to `dist/`. The history API (`node server/index.ts`) must be reachable from the app **on the same origin** under `/_api/`, because the session cookie is host-only and the API never grants CORS. The browser must also be able to reach Ollama, which you can arrange in one of two ways:

- **Same origin:** serve `dist/` behind a reverse proxy that forwards `/_api/` to the API and `/api/` to Ollama, and build with `VITE_OLLAMA_URL=/`. `nginx/default.conf.template` is a working example, including the `auth_request` check that keeps Ollama behind sign-in.
- **Different origin for Ollama:** build with `VITE_OLLAMA_URL=https://ollama.example.com` (users can also change it in Settings), and start Ollama with `OLLAMA_ORIGINS=https://your-domain.com`. Note that Ollama itself then isn't behind your accounts.

The [hosted demo](https://ollama-gui.vercel.app) has no history server, so it can't be used with this version as is.

## Development

```bash
bun run lint       # ESLint
bun run test       # Vitest unit and integration tests
bun run test:coverage  # the same, with a coverage report
bun run test:e2e   # Playwright, against a mocked Ollama API
bun run build      # type-check (app and server) and production build
```

The API tests need a PostgreSQL they can use. Each suite creates and drops its own schema, but point them at a scratch database anyway:

```bash
createdb ollama_gui_test
TEST_DATABASE_URL=postgres://localhost/ollama_gui_test bun run test    # without it, server tests are skipped
E2E_DATABASE_URL=postgres://localhost/ollama_gui_e2e bun run test:e2e  # this one is emptied on every run
```

`e2e/real-ollama.spec.ts` runs the attachment and vision flows against a real Ollama instead of the mock. It's skipped by default:

```bash
ollama pull qwen3-vl:2b && ollama pull qwen3:0.6b
OLLAMA_REAL=1 bun run test:e2e real-ollama
```

The model search uses a snapshot of the Ollama library in `src/data/model-catalog.json`, built with [ollama-library-scraper](https://github.com/HelgeSverre/ollama-library-scraper). Refresh it with `bun run catalog:update`. The app itself never contacts ollama.com.

See `CLAUDE.md` for an overview of the code structure.

Built with [Vue](https://vuejs.org/), [Vite](https://vitejs.dev/), [Tailwind CSS](https://tailwindcss.com/), [VueUse](https://vueuse.org/), [Hono](https://hono.dev/), [node-postgres](https://node-postgres.com/), [Dexie](https://dexie.org/) (for importing old browser history), [markdown-it](https://github.com/markdown-it/markdown-it), [highlight.js](https://highlightjs.org/), [KaTeX](https://katex.org/) and [Tabler Icons](https://tabler.io/icons).

## License

[MIT](LICENSE.md)
