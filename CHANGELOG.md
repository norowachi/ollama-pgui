# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Storage**: Chats, messages and generation presets are now stored in PostgreSQL by a new API server (`server/`, Hono on Node) instead of the browser's IndexedDB. History is shared across browsers and devices and no longer depends on the origin or on the browser keeping site data.
- **Saving**: Changes are applied in the UI immediately and written through an ordered queue. A streaming reply costs one request per interval, writes are retried with backoff while the server is unreachable, and closing or reloading with unsaved changes asks first.
- **Search** (⌘K) now runs in the database, using a trigram index when `pg_trgm` is available.
- **Docker**: `compose.yml` now runs PostgreSQL, the API and the GUI next to Ollama. The Dockerfile has `web` (default) and `server` targets, and a `-server` image is published next to the web image.
- **Dev server**: forwards `/_api` to the history API (`bun run dev:server`).

### Added

- **Accounts (optional)**: `AUTH_ENABLED=true` adds username and password sign-in with private per-user history, hashed passwords (scrypt), hashed session tokens in an HttpOnly cookie, login rate limiting, optional closed registration (`ALLOW_REGISTRATION=false`) and `user:create` / `user:password` commands. The first account adopts history created in single-user mode.
- **nginx**: Ollama's `/api/` requires a valid session when accounts are on.
- **Robustness**: text a database can't store (NUL characters, unpaired surrogates) is repaired instead of failing the save, over-long titles are shortened, and a request the server rejects as a bug (HTTP 500) is reported once instead of being retried forever in front of every later save. Only unreachable or briefly unavailable servers (network errors, 408, 429, 502, 503, 504) are retried.
- **Sync status**: a warning in the sidebar and a status line in Settings → Data show when changes are waiting to be saved, with a Retry button.
- **Migration**: Settings → Data offers "Copy to server" when the browser still holds chats from earlier versions. The browser copy is left untouched, and chats that were already copied are skipped if you run it again.
- **CI**: the test job runs against a PostgreSQL service; Playwright runs a single-user and an accounts-enabled stack.

### Removed

- IndexedDB as the primary store. Dexie remains only to read old browser data for the one-time import.

## [2.0.8] - 2026-12-07

### Changed

- **Dependencies**: Updated `@stylistic/eslint-plugin` from 5.10.0 to 6.0.1 (#99) and 19 other runtime and development dependencies to their latest minor and patch releases (supersedes #100).
- **Model catalog**: Refreshed the Ollama library snapshot from 272 to 278 models.
- **Model catalog**: Updated pull counts, sizes, and capabilities of existing models.

### Added

- **Model catalog**: Added `qwen4`, `medgemma2`, `flint-1.1`, `glm-5.4`, `molmo3`, and `ergo`.

## [2.0.7] - 2026-11-23

### Changed

- **Dependencies**: Updated 9 minor and patch dependencies (#95) and `jsdom` from 30.1.3 to 31.0.1 (#96).
- **Model catalog**: Refreshed the Ollama library snapshot to 272 models.
- **Model catalog**: Updated pull counts, sizes, and capabilities of existing models.
- **CI**: The model catalog refresh workflow no longer runs on a schedule; the catalog is refreshed locally before each release.

### Added

- **Model catalog**: Added `ripple-preview`, `inkling-2-mini`, `inkling-2-small`, and `hy4`.

### Removed

- **Model catalog**: Removed `minimax-m2.7` and `mistral-large-3`, which are no longer listed on ollama.com.

## [2.0.6] - 2026-11-09

### Changed

- **Dependencies**: Updated 17 runtime and development dependencies (#93).
- **Model catalog**: Refreshed the Ollama library snapshot from 260 to 270 models, with no removals (#89).
- **Model catalog**: Updated pull counts, sizes, and capabilities of existing models.

### Added

- **Model catalog**: Added `lfm3`, `lfm3-omni`, `mimo-v2.6`, `lfm3-vl`, `lfm3-audio`, `autotrust-jev`, `pplx-decider-flash`, `kimi-k3.1-pro`, `mimo-v2.6-flash`, and `mimo-v2.6-pro`.

## [2.0.5] - 2026-10-23

### Changed

- **Dependencies**: Updated minor-and-patch dependencies (10 updates)

### Added

- **Model catalog**: Added new models: `bonsai-2`, `beam`, `d1`, `nemotron-3.5-super`, `nemotron-3.5-bolt`, `pplx-decider`, `muse-spark-open`, `d1-omni`
- **Model catalog**: Additional models added in refresh: `minimax-m3.1-flash`, `flint`, `d3`, `phonon`

### Data

- **Model catalog**: Refreshed Ollama library snapshot from 256 to 260 models
- **Model catalog**: Updated pull counts, sizes, and capabilities of existing models

[2.0.6]: https://github.com/HelgeSverre/ollama-gui/compare/v2.0.5...v2.0.6
[2.0.5]: https://github.com/HelgeSverre/ollama-gui/compare/v2.0.4...v2.0.5
