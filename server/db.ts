import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

export type Pool = pg.Pool

const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EPIPE',
  '53300', // too_many_connections
])

/** Connection-level failures, as opposed to a bug or bad data: the request may work later. */
export function isDatabaseUnavailable(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  const code = e?.code ?? ''
  return (
    UNAVAILABLE_CODES.has(code) ||
    code.startsWith('08') || // connection exception
    code.startsWith('57P') || // admin shutdown, crash recovery, cannot connect now
    /connection terminated|timeout exceeded when trying to connect/i.test(
      e?.message ?? '',
    )
  )
}
export type Queryable = Pick<pg.Pool, 'query'>

export function createPool(connectionString: string): Pool {
  const pool = new pg.Pool({ connectionString, max: 10 })
  // An idle client dropping (database restart) must not crash the process
  pool.on('error', (error) => console.error('[db] idle client error:', error.message))
  return pool
}

/** The database may still be starting (docker compose); retry for a while before giving up. */
export async function waitForDb(pool: Pool, attempts = 30, delayMs = 1000) {
  for (let i = 1; ; i++) {
    try {
      await pool.query('select 1')
      return
    } catch (error) {
      if (i >= attempts) throw error
      console.log(
        `[db] waiting for database (${i}/${attempts}): ${(error as Error).message}`,
      )
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
}

// A path string, not a URL object: works whichever URL class is global (e.g. jsdom in tests)
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations')
const LOCK_ID = 727_274_001

/** Applies migrations/*.sql in name order, once each. Safe to run from several instances. */
export async function migrate(pool: Pool): Promise<string[]> {
  const client = await pool.connect()
  const applied: string[] = []
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_ID])
    await client.query(
      `create table if not exists schema_migrations (
         name text primary key,
         applied_at timestamptz not null default now()
       )`,
    )
    const done = new Set(
      (
        await client.query<{ name: string }>('select name from schema_migrations')
      ).rows.map((r) => r.name),
    )
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()
    for (const file of files) {
      if (done.has(file)) continue
      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8')
      try {
        await client.query('begin')
        await client.query(sql)
        await client.query('insert into schema_migrations (name) values ($1)', [file])
        await client.query('commit')
      } catch (error) {
        await client.query('rollback')
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`, {
          cause: error,
        })
      }
      applied.push(file)
    }
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {})
    client.release()
  }
  return applied
}

/** Runs `fn` in a transaction on one connection. */
export async function transaction<T>(
  pool: Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
