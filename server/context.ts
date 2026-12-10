import type { Config } from './config.ts'
import type { Pool } from './db.ts'
import type { AuthUser } from './auth.ts'
import { HttpError, sanitize } from './validate.ts'
import type { Context } from 'hono'

export interface AppDeps {
  pool: Pool
  config: Config
}

export type AppEnv = { Variables: { user: AuthUser } }

/** Request body as JSON, with a 400 instead of a crash on malformed input. */
export async function readJson(c: Context): Promise<unknown> {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON')
  }
  return sanitize(body)
}
