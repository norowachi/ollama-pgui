import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { ensureLocalUser, purgeExpiredSessions } from './auth.ts'
import { loadConfig } from './config.ts'
import { createPool, migrate, waitForDb } from './db.ts'

const config = loadConfig()
const pool = createPool(config.databaseUrl)

await waitForDb(pool)
const applied = await migrate(pool)
if (applied.length) console.log(`[db] applied migrations: ${applied.join(', ')}`)
await ensureLocalUser(pool)
await purgeExpiredSessions(pool)

const app = createApp({ pool, config })
const server = serve(
  { fetch: app.fetch, port: config.port, hostname: config.host },
  (info) => {
    console.log(
      `[api] listening on ${info.address}:${info.port} · accounts ${config.authEnabled ? (config.allowRegistration ? 'on (registration open)' : 'on (registration closed)') : 'off (single user)'}`,
    )
  },
)

const purge = setInterval(() => purgeExpiredSessions(pool).catch(() => {}), 60 * 60_000)
purge.unref()

function shutdown() {
  console.log('[api] shutting down')
  clearInterval(purge)
  server.close(() => void pool.end().finally(() => process.exit(0)))
  setTimeout(() => process.exit(1), 10_000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
