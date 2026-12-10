import { Hono } from 'hono'
import { transaction } from '../db.ts'
import { readJson, type AppDeps, type AppEnv } from '../context.ts'
import {
  CHAT_COLUMNS,
  NODE_COLUMNS,
  chatFromRow,
  nodeFromRow,
  upsertChat,
  upsertNodes,
} from '../queries.ts'
import { HttpError, parseChat, parseNode, record, type Json } from '../validate.ts'

const SNIPPET_RADIUS = 60
const MAX_IMPORT_CHATS = 100

export function searchRoutes({ pool }: AppDeps) {
  const app = new Hono<AppEnv>()

  app.get('/', async (c) => {
    const q = (c.req.query('q') ?? '').trim()
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 30, 1), 100)
    if (q.length < 2) return c.json([])
    const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const { rows } = await pool.query<{
      id: string
      chat_id: string
      title: string
      start: number
      excerpt: string
      len: number
    }>(
      `select m.id, m.chat_id, c.title,
              greatest(strpos(lower(m.search_text), lower($2)) - $4, 1) as start,
              substr(m.search_text,
                     greatest(strpos(lower(m.search_text), lower($2)) - $4, 1),
                     $4 * 2 + length($2)) as excerpt,
              length(m.search_text) as len
       from messages m join chats c on c.id = m.chat_id
       where m.user_id = $1 and m.search_text ilike $3
       order by c.updated_at desc, m.created_at desc
       limit $5`,
      [c.get('user').id, q, pattern, SNIPPET_RADIUS, limit],
    )
    return c.json(
      rows.map((r) => ({
        chatId: r.chat_id,
        nodeId: r.id,
        title: r.title,
        snippet:
          (r.start > 1 ? '…' : '') +
          r.excerpt.replace(/\s+/g, ' ') +
          (r.start - 1 + r.excerpt.length < r.len ? '…' : ''),
      })),
    )
  })

  return app
}

export function presetRoutes({ pool }: AppDeps) {
  const app = new Hono<AppEnv>()

  app.get('/', async (c) => {
    const { rows } = await pool.query(
      'select scope, settings from presets where user_id = $1',
      [c.get('user').id],
    )
    return c.json(rows)
  })

  // The global scope is the empty string, so scope travels in the body and query, not the path
  app.put('/', async (c) => {
    const body = record(await readJson(c), 'body')
    if (typeof body.scope !== 'string' || body.scope.length > 300)
      throw new HttpError(400, 'scope must be a string')
    const settings = record(body.settings, 'settings')
    if (JSON.stringify(settings).length > 100_000)
      throw new HttpError(400, 'settings is too large')
    await pool.query(
      `insert into presets (user_id, scope, settings) values ($1, $2, $3::jsonb)
       on conflict (user_id, scope) do update set settings = excluded.settings`,
      [c.get('user').id, body.scope, JSON.stringify(settings)],
    )
    return c.body(null, 204)
  })

  app.delete('/', async (c) => {
    await pool.query('delete from presets where user_id = $1 and scope = $2', [
      c.get('user').id,
      c.req.query('scope') ?? '',
    ])
    return c.body(null, 204)
  })

  return app
}

export function maintenanceRoutes({ pool }: AppDeps) {
  const app = new Hono<AppEnv>()

  /**
   * Replies still marked `streaming` were cut off by a reload or a closed tab. Marking them
   * aborted gives them their action bar back. A tab that is genuinely still streaming rewrites
   * its message within half a second, so a mistaken mark heals itself.
   */
  app.post('/repair-interrupted', async (c) => {
    const repaired = await transaction(pool, async (client) => {
      const { rows } = await client.query<{ id: string; parts: Json[] }>(
        `select id, parts from messages where user_id = $1 and status = 'streaming' for update`,
        [c.get('user').id],
      )
      for (const row of rows) {
        for (const part of row.parts) {
          if (part.type === 'reasoning' && part.durationMs === undefined) {
            part.durationMs = 0
            delete part.startedAt
          }
        }
        await client.query(
          `update messages set status = 'aborted', parts = $2::jsonb where id = $1`,
          [row.id, JSON.stringify(row.parts)],
        )
      }
      return rows.length
    })
    return c.json({ repaired })
  })

  app.get('/export', async (c) => {
    const userId = c.get('user').id
    const { rows: chats } = await pool.query(
      `select ${CHAT_COLUMNS} from chats where user_id = $1 order by updated_at desc`,
      [userId],
    )
    const { rows: nodes } = await pool.query(
      `select ${NODE_COLUMNS} from messages where user_id = $1 order by created_at, id`,
      [userId],
    )
    const byChat = new Map<string, ReturnType<typeof nodeFromRow>[]>()
    for (const row of nodes) {
      const list = byChat.get(row.chat_id)
      if (list) list.push(nodeFromRow(row))
      else byChat.set(row.chat_id, [nodeFromRow(row)])
    }
    return c.json({
      chats: chats.map((row) => ({
        ...chatFromRow(row),
        nodes: byChat.get(row.id) ?? [],
      })),
    })
  })

  /** Bulk-inserts whole chats (already re-keyed by the client). All or nothing. */
  app.post('/import', async (c) => {
    const body = record(await readJson(c), 'body')
    if (!Array.isArray(body.chats)) throw new HttpError(400, 'chats must be an array')
    if (body.chats.length > MAX_IMPORT_CHATS)
      throw new HttpError(413, 'Too many chats in one request')
    const entries = body.chats.map((raw) => {
      const entry = record(raw, 'chat')
      const nodes = Array.isArray(entry.nodes) ? entry.nodes.map(parseNode) : []
      return { chat: parseChat(entry), nodes }
    })
    await transaction(pool, async (client) => {
      for (const { chat, nodes } of entries) {
        await upsertChat(client, c.get('user').id, chat)
        await upsertNodes(client, c.get('user').id, nodes)
      }
    })
    return c.json({ imported: entries.length })
  })

  return app
}
