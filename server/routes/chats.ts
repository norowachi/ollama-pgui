import { Hono } from 'hono'
import { transaction } from '../db.ts'
import { readJson, type AppDeps, type AppEnv } from '../context.ts'
import {
  CHAT_COLUMNS,
  NODE_COLUMNS,
  chatFromRow,
  nodeFromRow,
  patchChat,
  upsertChat,
  upsertNodes,
} from '../queries.ts'
import {
  HttpError,
  isUuid,
  parseChat,
  parseChatPatch,
  parseNode,
  record,
} from '../validate.ts'

const MAX_BULK_NODES = 2000

function idParam(value: string | undefined) {
  if (!isUuid(value)) throw new HttpError(400, 'Invalid id')
  return value
}

export function chatRoutes({ pool }: AppDeps) {
  const app = new Hono<AppEnv>()

  app.get('/', async (c) => {
    const { rows } = await pool.query(
      `select ${CHAT_COLUMNS} from chats where user_id = $1 order by updated_at desc`,
      [c.get('user').id],
    )
    return c.json(rows.map(chatFromRow))
  })

  // Create or replace: safe to repeat if the client retries after a dropped connection
  app.put('/:id', async (c) => {
    const chat = parseChat(await readJson(c))
    if (chat.id !== idParam(c.req.param('id')))
      throw new HttpError(400, 'id does not match the URL')
    await upsertChat(pool, c.get('user').id, chat)
    return c.body(null, 204)
  })

  app.patch('/:id', async (c) => {
    const patch = parseChatPatch(await readJson(c))
    await patchChat(pool, c.get('user').id, idParam(c.req.param('id')), patch)
    return c.body(null, 204)
  })

  app.delete('/:id', async (c) => {
    await pool.query('delete from chats where id = $1 and user_id = $2', [
      idParam(c.req.param('id')),
      c.get('user').id,
    ])
    return c.body(null, 204)
  })

  app.delete('/', async (c) => {
    await pool.query('delete from chats where user_id = $1', [c.get('user').id])
    return c.body(null, 204)
  })

  app.get('/:id/nodes', async (c) => {
    const { rows } = await pool.query(
      `select ${NODE_COLUMNS} from messages
       where chat_id = $1 and user_id = $2 order by created_at, id`,
      [idParam(c.req.param('id')), c.get('user').id],
    )
    return c.json(rows.map(nodeFromRow))
  })

  return app
}

export function nodeRoutes({ pool }: AppDeps) {
  const app = new Hono<AppEnv>()

  // Create or replace one message. The client calls this every ~500 ms while a reply streams.
  app.put('/:id', async (c) => {
    const node = parseNode(await readJson(c))
    if (node.id !== idParam(c.req.param('id')))
      throw new HttpError(400, 'id does not match the URL')
    await upsertNodes(pool, c.get('user').id, [node])
    return c.body(null, 204)
  })

  app.post('/', async (c) => {
    const body = record(await readJson(c), 'body')
    if (!Array.isArray(body.nodes)) throw new HttpError(400, 'nodes must be an array')
    if (body.nodes.length > MAX_BULK_NODES)
      throw new HttpError(413, 'Too many nodes in one request')
    const nodes = body.nodes.map(parseNode)
    await transaction(pool, (client) => upsertNodes(client, c.get('user').id, nodes))
    return c.body(null, 204)
  })

  // Deleting a message deletes everything below it (foreign key cascade)
  app.delete('/:id', async (c) => {
    await pool.query('delete from messages where id = $1 and user_id = $2', [
      idParam(c.req.param('id')),
      c.get('user').id,
    ])
    return c.body(null, 204)
  })

  return app
}
