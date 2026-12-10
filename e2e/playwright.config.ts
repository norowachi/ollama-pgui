import { defineConfig } from '@playwright/test'

// Dedicated ports so e2e runs alongside a normal `bun run dev` on 5173 and its API on 3001
const PORT = 5180
const API_PORT = 3180
// A second API + dev server with accounts switched on, for accounts.spec.ts
const AUTH_API_PORT = 3181
export const AUTH_PORT = 5181
// A throwaway database: the tests empty it between runs. Never point this at real data.
export const DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgres://postgres@localhost:5432/ollama_gui_e2e'

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1280, height: 800 },
    actionTimeout: 10_000,
    // Use a browser you already have instead of Playwright's download
    launchOptions: { executablePath: process.env.E2E_CHROMIUM_PATH || undefined },
  },
  webServer: [
    {
      command: 'node server/index.ts',
      cwd: '..',
      port: API_PORT,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: {
        DATABASE_URL,
        PORT: String(API_PORT),
        AUTH_ENABLED: 'false',
        HOST: '127.0.0.1',
      },
    },
    {
      command: `bunx vite --port ${PORT} --strictPort --bypass-lock`,
      cwd: '..',
      port: PORT,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { API_URL: `http://127.0.0.1:${API_PORT}` },
    },
    {
      command: 'node server/index.ts',
      cwd: '..',
      port: AUTH_API_PORT,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: {
        DATABASE_URL,
        PORT: String(AUTH_API_PORT),
        AUTH_ENABLED: 'true',
        ALLOW_REGISTRATION: 'true',
        HOST: '127.0.0.1',
        SCRYPT_N: '1024', // fast hashing; production default is 65536
      },
    },
    {
      command: `bunx vite --port ${AUTH_PORT} --strictPort --bypass-lock`,
      cwd: '..',
      port: AUTH_PORT,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
      env: { API_URL: `http://127.0.0.1:${AUTH_API_PORT}` },
    },
  ],
})
