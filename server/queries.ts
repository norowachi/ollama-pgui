import type { Queryable } from './db.ts'
import { HttpError, type ChatInput, type ChatPatch, type NodeInput } from './validate.ts'

// --- Row ↔ API shape. Optional fields are omitted when unset, matching the client's types. ---

interface ChatRow {
  id: string
  title: string
  model: string
  created_at: Date
  updated_at: Date
  pinned: boolean
  archived: boolean
  active_leaf_id: string | null
  settings: unknown
  title_generated: boolean
}

export function chatFromRow(r: ChatRow) {
  return {
    id: r.id,
    title: r.title,
    model: r.model,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    ...(r.pinned ? { pinned: true } : {}),
    ...(r.archived ? { archived: true } : {}),
    activeLeafId: r.active_leaf_id,
    ...(r.settings ? { settings: r.settings } : {}),
    ...(r.title_generated ? { titleGenerated: true } : {}),
  }
}

interface NodeRow {
  id: string
  chat_id: string
  parent_id: string | null
  role: string
  status: string
  parts: unknown
  meta: unknown
  created_at: Date
}

export function nodeFromRow(r: NodeRow) {
  return {
    id: r.id,
    chatId: r.chat_id,
    parentId: r.parent_id,
    role: r.role,
    parts: r.parts,
    status: r.status,
    ...(r.meta ? { meta: r.meta } : {}),
    createdAt: r.created_at.toISOString(),
  }
}

export const CHAT_COLUMNS =
  'id, title, model, created_at, updated_at, pinned, archived, active_leaf_id, settings, title_generated'
export const NODE_COLUMNS =
  'id, chat_id, parent_id, role, status, parts, meta, created_at'

// jsonb parameters must be serialised by hand: node-postgres turns JS arrays into PG arrays.
const json = (value: unknown) => (value === null ? null : JSON.stringify(value))

/** Creates or replaces a chat. Idempotent, so a retried request is harmless. */
export async function upsertChat(db: Queryable, userId: string, c: ChatInput) {
  const result = await db.query(
    `insert into chats (id, user_id, title, model, created_at, updated_at, pinned, archived,
                        active_leaf_id, settings, title_generated)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
     on conflict (id) do update set
       title = excluded.title, model = excluded.model, updated_at = excluded.updated_at,
       pinned = excluded.pinned, archived = excluded.archived,
       active_leaf_id = excluded.active_leaf_id, settings = excluded.settings,
       title_generated = excluded.title_generated
     where chats.user_id = excluded.user_id`,
    [
      c.id,
      userId,
      c.title,
      c.model,
      c.createdAt,
      c.updatedAt,
      c.pinned,
      c.archived,
      c.activeLeafId,
      json(c.settings),
      c.titleGenerated,
    ],
  )
  if (result.rowCount === 0) throw new HttpError(409, 'Chat id is already in use')
}

const PATCH_COLUMNS: Record<keyof ChatPatch, string> = {
  title: 'title',
  model: 'model',
  updatedAt: 'updated_at',
  pinned: 'pinned',
  archived: 'archived',
  activeLeafId: 'active_leaf_id',
  settings: 'settings',
  titleGenerated: 'title_generated',
}

export async function patchChat(
  db: Queryable,
  userId: string,
  id: string,
  patch: ChatPatch,
) {
  const sets: string[] = []
  const values: unknown[] = [id, userId]
  for (const [key, value] of Object.entries(patch) as [keyof ChatPatch, unknown][]) {
    values.push(key === 'settings' ? json(value) : value)
    sets.push(
      `${PATCH_COLUMNS[key]} = $${values.length}${key === 'settings' ? '::jsonb' : ''}`,
    )
  }
  if (!sets.length) return
  const result = await db.query(
    `update chats set ${sets.join(', ')} where id = $1 and user_id = $2`,
    values,
  )
  if (result.rowCount === 0) throw new HttpError(404, 'Chat not found')
}

const NODE_CHUNK = 200

/**
 * Creates or replaces messages. Every chat they belong to must be the user's, and an id already
 * used by someone else's message is rejected rather than overwritten.
 */
export async function upsertNodes(db: Queryable, userId: string, input: NodeInput[]) {
  // Later entries win, and ON CONFLICT can't touch one row twice in a statement
  const nodes = [...new Map(input.map((n) => [n.id, n])).values()]
  if (!nodes.length) return
  const chatIds = [...new Set(nodes.map((n) => n.chatId))]
  const owned = await db.query(
    'select id from chats where user_id = $1 and id = any($2::uuid[])',
    [userId, chatIds],
  )
  if (owned.rowCount !== chatIds.length) throw new HttpError(404, 'Chat not found')

  for (let i = 0; i < nodes.length; i += NODE_CHUNK) {
    const chunk = nodes.slice(i, i + NODE_CHUNK)
    const values: unknown[] = []
    const rows = chunk.map((n) => {
      values.push(
        n.id,
        n.chatId,
        userId,
        n.parentId,
        n.role,
        n.status,
        json(n.parts),
        json(n.meta),
        n.searchText,
        n.createdAt,
      )
      const at = values.length - 9
      return `($${at}, $${at + 1}, $${at + 2}, $${at + 3}, $${at + 4}, $${at + 5}, $${at + 6}::jsonb, $${at + 7}::jsonb, $${at + 8}, $${at + 9})`
    })
    const result = await db.query(
      `insert into messages (id, chat_id, user_id, parent_id, role, status, parts, meta,
                             search_text, created_at)
       values ${rows.join(', ')}
       on conflict (id) do update set
         parent_id = excluded.parent_id, role = excluded.role, status = excluded.status,
         parts = excluded.parts, meta = excluded.meta, search_text = excluded.search_text
       where messages.user_id = excluded.user_id and messages.chat_id = excluded.chat_id`,
      values,
    )
    if (result.rowCount !== chunk.length)
      throw new HttpError(409, 'Message id is already in use')
  }
}
