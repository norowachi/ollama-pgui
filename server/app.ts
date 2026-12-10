import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { bodyLimit } from 'hono/body-limit'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { LOCAL_USER_ID, LOCAL_USERNAME, SESSION_COOKIE, userForSession } from './auth.ts'
import { type AppDeps, type AppEnv } from './context.ts'
import { authRoutes } from './routes/auth.ts'
import { chatRoutes, nodeRoutes } from './routes/chats.ts'
import { maintenanceRoutes, presetRoutes, searchRoutes } from './routes/library.ts'
import { isDatabaseUnavailable } from './db.ts'
import { HttpError } from './validate.ts'

/** Everything lives under this prefix so one reverse proxy can serve it next to Ollama's /api. */
export const API_PREFIX = '/_api'

export function createApp(deps: AppDeps) {
  const { pool, config } = deps
  const app = new Hono<AppEnv>().basePath(API_PREFIX)

  app.use(
    '*',
    bodyLimit({
      maxSize: config.maxBodyMb * 1024 * 1024,
      onError: (c) => c.json({ error: 'Request is too large' }, 413),
    }),
  )

  // Browsers can't send application/json cross-site without a CORS preflight, which this API
  // never grants. Requiring it is what keeps cross-site form posts out (alongside SameSite=Lax).
  app.use('*', async (c, next) => {
    const method = c.req.method
    const type = c.req.header('content-type')?.toLowerCase() ?? ''
    if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
      !type.startsWith('application/json')
    )
      throw new HttpError(415, 'Content-Type must be application/json')
    await next()
  })

  app.get('/health', async (c) => {
    await pool.query('select 1')
    return c.json({ ok: true })
  })

  app.route('/auth', authRoutes(deps))

  // Everything below needs a user: the signed-in one, or the implicit account without auth.
  const requireUser = createMiddleware<AppEnv>(async (c, next) => {
    if (!config.authEnabled) {
      c.set('user', { id: LOCAL_USER_ID, username: LOCAL_USERNAME })
      return next()
    }
    const token = getCookie(c, SESSION_COOKIE)
    const user = token ? await userForSession(pool, token, config.sessionTtlDays) : null
    if (!user) throw new HttpError(401, 'Sign in required')
    c.set('user', user)
    return next()
  })
  for (const path of ['/chats', '/nodes', '/search', '/presets', '/maintenance']) {
    app.use(path, requireUser)
    app.use(`${path}/*`, requireUser)
  }

  app.route('/chats', chatRoutes(deps))
  app.route('/nodes', nodeRoutes(deps))
  app.route('/search', searchRoutes(deps))
  app.route('/presets', presetRoutes(deps))
  app.route('/maintenance', maintenanceRoutes(deps))

  app.notFound((c) => c.json({ error: 'Not found' }, 404))

  app.onError((error, c) => {
    if (error instanceof HttpError)
      return c.json({ error: error.message }, error.status as ContentfulStatusCode)
    const code = (error as { code?: string }).code ?? ''
    // foreign key: e.g. a message whose parent was deleted in the meantime
    if (code === '23503')
      return c.json({ error: 'Referenced item no longer exists' }, 409)
    // Class 22 is "data exception": a value PostgreSQL can't store. Retrying never helps, so say 400
    if (code.startsWith('22')) return c.json({ error: 'Invalid value' }, 400)
    // The database is down, restarting or full of connections. The client retries 503 later
    if (isDatabaseUnavailable(error))
      return c.json({ error: 'The database is unavailable' }, 503, { 'Retry-After': '5' })
    console.error('[api] unhandled error:', error)
    return c.json({ error: 'Internal server error' }, 500)
  })

  return app
}
