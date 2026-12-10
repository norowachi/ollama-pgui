import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { Pool, Queryable } from './db.ts'

export const LOCAL_USER_ID = '00000000-0000-4000-8000-000000000000'
export const LOCAL_USERNAME = 'local'

export interface AuthUser {
  id: string
  username: string
}

// --- Password hashing (scrypt, parameters stored in the hash so they can be raised later) ---

const KEY_LEN = 32

/** Runs at most `limit` tasks at once; the rest wait their turn. */
export class Semaphore {
  #free: number
  #waiting: (() => void)[] = []

  constructor(limit: number) {
    this.#free = limit
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--
    else await new Promise<void>((resolve) => this.#waiting.push(resolve))
    try {
      return await task()
    } finally {
      // Hand the slot straight to the next waiter, or give it back
      const next = this.#waiting.shift()
      if (next) next()
      else this.#free++
    }
  }
}

// Each scrypt at the default cost needs ~64 MB and a core. Sign-in and sign-up are open to
// anyone who can reach the server, so cap how many run at once instead of letting a burst of
// requests exhaust memory.
const hashing = new Semaphore(4)

function derive(password: string, salt: Buffer, N: number, r: number, p: number) {
  return hashing.run(
    () =>
      new Promise<Buffer>((resolve, reject) =>
        scrypt(
          password.normalize('NFKC'),
          salt,
          KEY_LEN,
          { N, r, p, maxmem: 256 * N * r + 1024 * 1024 },
          (error, key) => (error ? reject(error) : resolve(key)),
        ),
      ),
  )
}

export async function hashPassword(password: string, N: number): Promise<string> {
  const salt = randomBytes(16)
  const key = await derive(password, salt, N, 8, 1)
  return `scrypt$${N}$8$1$${salt.toString('base64')}$${key.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split('$')
  if (scheme !== 'scrypt' || !salt || !hash) return false
  const expected = Buffer.from(hash, 'base64')
  const actual = await derive(
    password,
    Buffer.from(salt, 'base64'),
    Number(n),
    Number(r),
    Number(p),
  )
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// --- Sessions: an opaque random token in a cookie, only its SHA-256 is stored ---

export const SESSION_COOKIE = 'ollama_gui_session'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

export async function createSession(
  db: Queryable,
  userId: string,
  ttlDays: number,
): Promise<{ token: string; maxAge: number }> {
  const token = randomBytes(32).toString('base64url')
  const maxAge = ttlDays * 86400
  await db.query(
    `insert into sessions (token_hash, user_id, expires_at)
     values ($1, $2, now() + make_interval(secs => $3))`,
    [sha256(token), userId, maxAge],
  )
  return { token, maxAge }
}

/** Resolves a session token to its user, sliding the expiry forward once half the TTL is used. */
export async function userForSession(
  db: Queryable,
  token: string,
  ttlDays: number,
): Promise<AuthUser | null> {
  const ttl = ttlDays * 86400
  const { rows } = await db.query<{ id: string; username: string; renew: boolean }>(
    `select u.id, u.username, s.expires_at < now() + make_interval(secs => $2) as renew
     from sessions s join users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > now()`,
    [sha256(token), ttl / 2],
  )
  const row = rows[0]
  if (!row) return null
  if (row.renew)
    await db.query(
      `update sessions set expires_at = now() + make_interval(secs => $2) where token_hash = $1`,
      [sha256(token), ttl],
    )
  return { id: row.id, username: row.username }
}

export async function deleteSession(db: Queryable, token: string) {
  await db.query('delete from sessions where token_hash = $1', [sha256(token)])
}

export async function purgeExpiredSessions(db: Queryable) {
  await db.query('delete from sessions where expires_at <= now()')
}

// --- Users ---

/** The implicit account used when AUTH_ENABLED=false. It has no password and cannot sign in. */
export async function ensureLocalUser(db: Queryable) {
  await db.query(
    `insert into users (id, username, password_hash) values ($1, $2, null)
     on conflict (id) do nothing`,
    [LOCAL_USER_ID, LOCAL_USERNAME],
  )
}

export function isUniqueViolation(error: unknown) {
  return (error as { code?: string } | null)?.code === '23505'
}

/**
 * Creates an account. The first real account adopts whatever was stored in single-user mode,
 * so switching AUTH_ENABLED on doesn't orphan existing history.
 */
export async function createUser(
  pool: Pool,
  username: string,
  password: string,
  scryptN: number,
): Promise<AuthUser> {
  const hash = await hashPassword(password, scryptN)
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query('select pg_advisory_xact_lock(727274002)')
    const { rows: first } = await client.query(
      'select not exists (select 1 from users where password_hash is not null) as first',
    )
    const { rows } = await client.query<{ id: string }>(
      'insert into users (username, password_hash) values ($1, $2) returning id',
      [username, hash],
    )
    const id = rows[0]!.id
    if (first[0].first) {
      await client.query('update chats set user_id = $1 where user_id = $2', [
        id,
        LOCAL_USER_ID,
      ])
      await client.query('update messages set user_id = $1 where user_id = $2', [
        id,
        LOCAL_USER_ID,
      ])
      await client.query(
        `insert into presets (user_id, scope, settings)
         select $1, scope, settings from presets where user_id = $2`,
        [id, LOCAL_USER_ID],
      )
      await client.query('delete from presets where user_id = $1', [LOCAL_USER_ID])
    }
    await client.query('commit')
    return { id, username }
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export async function setPassword(
  pool: Pool,
  username: string,
  password: string,
  scryptN: number,
): Promise<boolean> {
  const hash = await hashPassword(password, scryptN)
  const { rows } = await pool.query<{ id: string }>(
    `update users set password_hash = $2
     where lower(username) = lower($1) and password_hash is not null returning id`,
    [username, hash],
  )
  if (!rows[0]) return false
  // A changed password signs out every device
  await pool.query('delete from sessions where user_id = $1', [rows[0].id])
  return true
}

/** Same cost as a real check, so response time doesn't reveal which usernames exist. */
let dummyHash: Promise<string> | undefined
export function verifyAgainstDummy(password: string, scryptN: number) {
  dummyHash ??= hashPassword('not-a-real-password', scryptN)
  return dummyHash.then((hash) => verifyPassword(password, hash))
}

// --- Rate limiting (in memory, per process) ---

const MAX_TRACKED_KEYS = 10_000

export class RateLimiter {
  #hits = new Map<string, number[]>()
  #max: number
  #windowMs: number

  constructor(max: number, windowMs: number) {
    this.#max = max
    this.#windowMs = windowMs
  }

  #recent(key: string, now: number) {
    const recent = (this.#hits.get(key) ?? []).filter((t) => now - t < this.#windowMs)
    if (recent.length) this.#hits.set(key, recent)
    else this.#hits.delete(key)
    return recent
  }

  blocked(key: string, now = Date.now()) {
    return this.#recent(key, now).length >= this.#max
  }

  hit(key: string, now = Date.now()) {
    // Keys include attacker-chosen usernames, so the map must not grow without bound: once it is
    // large, drop every key whose attempts have all aged out of the window
    if (this.#hits.size >= MAX_TRACKED_KEYS) this.#sweep(now)
    this.#hits.set(key, [...this.#recent(key, now), now])
  }

  #sweep(now: number) {
    for (const [key, times] of this.#hits)
      if (times.every((t) => now - t >= this.#windowMs)) this.#hits.delete(key)
  }

  get size() {
    return this.#hits.size
  }

  reset(key: string) {
    this.#hits.delete(key)
  }
}
