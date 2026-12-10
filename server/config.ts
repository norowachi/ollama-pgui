export interface Config {
  databaseUrl: string
  port: number
  host: string
  /** When false the API is single-user and open: everything belongs to one implicit account. */
  authEnabled: boolean
  /** Only meaningful with authEnabled. Existing accounts can still sign in when false. */
  allowRegistration: boolean
  sessionTtlDays: number
  /** 'auto' sets the Secure cookie flag when the request arrived over HTTPS. */
  cookieSecure: 'auto' | boolean
  maxBodyMb: number
  /** Read the client IP from X-Forwarded-For (for rate limiting). Only enable behind a proxy. */
  trustProxy: boolean
  /** scrypt cost parameter N. Stored per hash, so changing it never locks anyone out. */
  scryptN: number
}

const truthy = new Set(['1', 'true', 'yes', 'on'])
const falsy = new Set(['0', 'false', 'no', 'off'])

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback
  const v = value.trim().toLowerCase()
  if (truthy.has(v)) return true
  if (falsy.has(v)) return false
  throw new Error(`Expected a boolean, got "${value}"`)
}

function int(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(`${name} must be a positive integer`)
  return n
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Config {
  const databaseUrl = env.DATABASE_URL?.trim()
  if (!databaseUrl)
    throw new Error(
      'DATABASE_URL is required, e.g. postgres://user:pass@localhost:5432/ollama_gui',
    )
  const secure = env.COOKIE_SECURE?.trim().toLowerCase()
  return {
    databaseUrl,
    port: int(env.PORT, 3001, 'PORT'),
    host: env.HOST?.trim() || '0.0.0.0',
    authEnabled: bool(env.AUTH_ENABLED, false),
    allowRegistration: bool(env.ALLOW_REGISTRATION, true),
    sessionTtlDays: int(env.SESSION_TTL_DAYS, 30, 'SESSION_TTL_DAYS'),
    cookieSecure: !secure || secure === 'auto' ? 'auto' : bool(secure, false),
    maxBodyMb: int(env.MAX_BODY_MB, 64, 'MAX_BODY_MB'),
    trustProxy: bool(env.TRUST_PROXY, false),
    scryptN: int(env.SCRYPT_N, 65536, 'SCRYPT_N'),
  }
}
