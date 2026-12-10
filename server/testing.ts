import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { createApp } from './app.ts'
import { ensureLocalUser } from './auth.ts'
import { loadConfig, type Config } from './config.ts'
import { createPool, migrate, type Pool } from './db.ts'

/** Integration tests need a database. Without TEST_DATABASE_URL they are skipped. */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

export interface TestServer {
  pool: Pool
  config: Config
  app: ReturnType<typeof createApp>
  close(): Promise<void>
}

/** Boots the API against its own throwaway schema, so tests never touch real data. */
export async function startTestServer(
  env: Record<string, string> = {},
): Promise<TestServer> {
  const schema = `test_${randomBytes(6).toString('hex')}`
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL })
  await admin.connect()
  await admin.query(`create schema ${schema}`)

  const url = new URL(TEST_DATABASE_URL!)
  url.searchParams.set('options', `-c search_path=${schema},public`)
  const config = loadConfig({ DATABASE_URL: url.toString(), SCRYPT_N: '1024', ...env })
  const pool = createPool(config.databaseUrl)
  await migrate(pool)
  await ensureLocalUser(pool)
  return {
    pool,
    config,
    app: createApp({ pool, config }),
    async close() {
      await pool.end()
      await admin.query(`drop schema ${schema} cascade`)
      await admin.end()
    },
  }
}

let counter = 0
/** Deterministic, valid v4 UUIDs for readable tests. */
export const id = (n = ++counter) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

/** Tiny HTTP client over app.request() that keeps cookies like a browser. */
export function browser(server: TestServer) {
  const jar = new Map<string, string>()
  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const res = await server.app.request(`/_api${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';')
      const [name, ...rest] = pair!.split('=')
      const value = rest.join('=')
      if (/max-age=0/i.test(line) || !value) jar.delete(name!)
      else jar.set(name!, value)
    }
    const text = await res.text()
    // Tests index into arbitrary response shapes
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let json: any = undefined
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      // not JSON
    }
    return { status: res.status, json, headers: res.headers, text }
  }
  return {
    get: (path: string) => call('GET', path),
    post: (path: string, body: unknown = {}) => call('POST', path, body),
    put: (path: string, body: unknown) => call('PUT', path, body),
    patch: (path: string, body: unknown) => call('PATCH', path, body),
    delete: (path: string) => call('DELETE', path),
    raw: call,
    jar,
  }
}

export const chatBody = (cid: string, extra: Record<string, unknown> = {}) => ({
  id: cid,
  title: 'A chat',
  model: 'llama3',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  activeLeafId: null,
  ...extra,
})

export const nodeBody = (
  nid: string,
  cid: string,
  parentId: string | null,
  extra: Record<string, unknown> = {},
) => ({
  id: nid,
  chatId: cid,
  parentId,
  role: 'user',
  status: 'done',
  parts: [{ type: 'text', text: 'hello' }],
  createdAt: '2026-12-01T10:00:01.000Z',
  ...extra,
})
