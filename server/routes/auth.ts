import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { getConnInfo } from '@hono/node-server/conninfo'
import {
  RateLimiter,
  SESSION_COOKIE,
  createSession,
  createUser,
  deleteSession,
  isUniqueViolation,
  userForSession,
  verifyAgainstDummy,
  verifyPassword,
  type AuthUser,
} from '../auth.ts'
import { readJson, type AppDeps, type AppEnv } from '../context.ts'
import { HttpError, parseCredentials } from '../validate.ts'

const FIFTEEN_MIN = 15 * 60_000

export function authRoutes({ pool, config }: AppDeps) {
  const app = new Hono<AppEnv>()
  const failedLogins = new RateLimiter(10, FIFTEEN_MIN)
  const failedLoginsByIp = new RateLimiter(40, FIFTEEN_MIN)
  const registrations = new RateLimiter(10, 60 * 60_000)

  function clientIp(c: Context) {
    if (config.trustProxy) {
      const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
      if (forwarded) return forwarded
    }
    try {
      return getConnInfo(c).remote.address ?? 'unknown'
    } catch {
      return 'unknown'
    }
  }

  function isHttps(c: Context) {
    const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim()
    return proto === 'https' || new URL(c.req.url).protocol === 'https:'
  }

  async function startSession(c: Context, user: AuthUser) {
    const { token, maxAge } = await createSession(pool, user.id, config.sessionTtlDays)
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge,
      secure: config.cookieSecure === 'auto' ? isHttps(c) : config.cookieSecure,
    })
  }

  const requireAuthEnabled = () => {
    if (!config.authEnabled)
      throw new HttpError(404, 'Accounts are not enabled on this server')
  }

  /** Whether the browser is signed in. Public: the client calls it first to decide what to show. */
  app.get('/me', async (c) => {
    const token = getCookie(c, SESSION_COOKIE)
    const user =
      config.authEnabled && token
        ? await userForSession(pool, token, config.sessionTtlDays)
        : null
    return c.json({
      authEnabled: config.authEnabled,
      allowRegistration: config.authEnabled && config.allowRegistration,
      user,
    })
  })

  /** 204 or 401, for a reverse proxy's auth_request (see nginx/default.conf.template). */
  app.get('/check', async (c) => {
    if (!config.authEnabled) return c.body(null, 204)
    const token = getCookie(c, SESSION_COOKIE)
    const user = token ? await userForSession(pool, token, config.sessionTtlDays) : null
    return c.body(null, user ? 204 : 401)
  })

  app.post('/register', async (c) => {
    requireAuthEnabled()
    if (!config.allowRegistration) throw new HttpError(403, 'Registration is disabled')
    const ip = clientIp(c)
    if (registrations.blocked(ip))
      throw new HttpError(429, 'Too many sign-ups, try again later')
    const { username, password } = parseCredentials(await readJson(c), { strict: true })
    registrations.hit(ip)
    try {
      const user = await createUser(pool, username, password, config.scryptN)
      await startSession(c, user)
      return c.json({ user }, 201)
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, 'That username is taken')
      throw error
    }
  })

  app.post('/login', async (c) => {
    requireAuthEnabled()
    const { username, password } = parseCredentials(await readJson(c), { strict: false })
    const ip = clientIp(c)
    const key = `${ip}|${username.toLowerCase()}`
    if (failedLogins.blocked(key) || failedLoginsByIp.blocked(ip))
      throw new HttpError(429, 'Too many failed attempts, try again in a few minutes')

    const { rows } = await pool.query<{
      id: string
      username: string
      password_hash: string | null
    }>(
      'select id, username, password_hash from users where lower(username) = lower($1)',
      [username],
    )
    const row = rows[0]
    const ok = row?.password_hash
      ? await verifyPassword(password, row.password_hash)
      : (await verifyAgainstDummy(password, config.scryptN), false)
    if (!ok || !row) {
      failedLogins.hit(key)
      failedLoginsByIp.hit(ip)
      throw new HttpError(401, 'Wrong username or password')
    }
    failedLogins.reset(key)
    const user = { id: row.id, username: row.username }
    await startSession(c, user)
    return c.json({ user })
  })

  app.post('/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE)
    if (token) await deleteSession(pool, token)
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.body(null, 204)
  })

  return app
}
