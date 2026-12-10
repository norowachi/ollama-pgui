/** Hand-rolled request validation: small payload shapes, no schema library needed. */

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const bad = (message: string) => new HttpError(400, message)

const MAX_DEPTH = 64

/**
 * PostgreSQL cannot store NUL characters in text or jsonb, and rejects unpaired surrogates in
 * jsonb. Both can appear in model output or attached files, and a failing write must never
 * block the ones behind it, so they are repaired instead of refused: NUL is dropped and an
 * unpaired surrogate becomes U+FFFD. Applied to every request body before validation.
 */
export function sanitize<T>(value: T, depth = 0): T {
  if (typeof value === 'string')
    return (
      value.includes('\u0000') ? value.replaceAll('\u0000', '') : value
    ).toWellFormed() as T
  if (value === null || typeof value !== 'object') return value
  if (depth > MAX_DEPTH) throw bad('Request body is nested too deeply')
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1)) as T
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value))
    out[sanitize(key)] = sanitize(item, depth + 1)
  return out as T
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && UUID_RE.test(v)

export const ROLES = ['user', 'assistant', 'system', 'tool'] as const
export const STATUSES = ['streaming', 'done', 'aborted', 'error'] as const
const PART_TYPES = ['text', 'reasoning', 'file', 'tool-call', 'error']

const MAX_PARTS = 500
const MAX_SETTINGS_BYTES = 100_000

export type Json = Record<string, unknown>

export function record(value: unknown, what: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw bad(`${what} must be an object`)
  return value as Json
}

function uuid(value: unknown, field: string): string {
  if (!isUuid(value)) throw bad(`${field} must be a UUID`)
  return value
}

function nullableUuid(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : uuid(value, field)
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw bad(`${field} must be a string`)
  // Over-long titles and model names are shortened, not refused: one odd chat must not make a
  // whole import or save fail
  return value.length > max ? value.slice(0, max) : value
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw bad(`${field} must be a boolean`)
  return value
}

function date(value: unknown, field: string): Date {
  const d =
    typeof value === 'string' || typeof value === 'number' ? new Date(value) : null
  if (!d || Number.isNaN(d.getTime())) throw bad(`${field} must be a date`)
  return d
}

function nullableObject(value: unknown, field: string, maxBytes = Infinity): Json | null {
  if (value === null || value === undefined) return null
  const obj = record(value, field)
  if (maxBytes !== Infinity && JSON.stringify(obj).length > maxBytes)
    throw bad(`${field} is too large`)
  return obj
}

export interface ChatInput {
  id: string
  title: string
  model: string
  createdAt: Date
  updatedAt: Date
  pinned: boolean
  archived: boolean
  activeLeafId: string | null
  settings: Json | null
  titleGenerated: boolean
}

export function parseChat(raw: unknown): ChatInput {
  const b = record(raw, 'chat')
  return {
    id: uuid(b.id, 'id'),
    title: text(b.title ?? 'New chat', 'title', 500),
    model: text(b.model ?? '', 'model', 300),
    createdAt: date(b.createdAt, 'createdAt'),
    updatedAt: date(b.updatedAt ?? b.createdAt, 'updatedAt'),
    pinned: b.pinned === undefined ? false : flag(b.pinned, 'pinned'),
    archived: b.archived === undefined ? false : flag(b.archived, 'archived'),
    activeLeafId: nullableUuid(b.activeLeafId, 'activeLeafId'),
    settings: nullableObject(b.settings, 'settings', MAX_SETTINGS_BYTES),
    titleGenerated:
      b.titleGenerated === undefined ? false : flag(b.titleGenerated, 'titleGenerated'),
  }
}

export type ChatPatch = Partial<Omit<ChatInput, 'id' | 'createdAt'>>

/** Only the keys present are changed. `null` resets a field to its default. */
export function parseChatPatch(raw: unknown): ChatPatch {
  const b = record(raw, 'patch')
  const out: ChatPatch = {}
  if ('title' in b) out.title = text(b.title, 'title', 500)
  if ('model' in b) out.model = text(b.model, 'model', 300)
  if ('updatedAt' in b) out.updatedAt = date(b.updatedAt, 'updatedAt')
  if ('pinned' in b) out.pinned = b.pinned === null ? false : flag(b.pinned, 'pinned')
  if ('archived' in b)
    out.archived = b.archived === null ? false : flag(b.archived, 'archived')
  if ('activeLeafId' in b) out.activeLeafId = nullableUuid(b.activeLeafId, 'activeLeafId')
  if ('settings' in b)
    out.settings = nullableObject(b.settings, 'settings', MAX_SETTINGS_BYTES)
  if ('titleGenerated' in b)
    out.titleGenerated =
      b.titleGenerated === null ? false : flag(b.titleGenerated, 'titleGenerated')
  return out
}

export interface NodeInput {
  id: string
  chatId: string
  parentId: string | null
  role: (typeof ROLES)[number]
  status: (typeof STATUSES)[number]
  parts: Json[]
  meta: Json | null
  createdAt: Date
  searchText: string
}

export function parseNode(raw: unknown): NodeInput {
  const b = record(raw, 'node')
  if (!ROLES.includes(b.role as never)) throw bad('role is invalid')
  if (!STATUSES.includes(b.status as never)) throw bad('status is invalid')
  if (!Array.isArray(b.parts)) throw bad('parts must be an array')
  if (b.parts.length > MAX_PARTS) throw bad('too many parts')
  const parts = b.parts.map((p) => {
    const part = record(p, 'part')
    if (!PART_TYPES.includes(part.type as string)) throw bad('part type is invalid')
    return part
  })
  return {
    id: uuid(b.id, 'id'),
    chatId: uuid(b.chatId, 'chatId'),
    parentId: nullableUuid(b.parentId, 'parentId'),
    role: b.role as NodeInput['role'],
    status: b.status as NodeInput['status'],
    parts,
    meta: nullableObject(b.meta, 'meta'),
    createdAt: date(b.createdAt, 'createdAt'),
    searchText: parts
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join(''),
  }
}

export interface Credentials {
  username: string
  password: string
}

export const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/

export function parseCredentials(
  raw: unknown,
  { strict }: { strict: boolean },
): Credentials {
  const b = record(raw, 'credentials')
  const username = typeof b.username === 'string' ? b.username.trim() : ''
  const password = typeof b.password === 'string' ? b.password : ''
  if (strict) {
    if (!USERNAME_RE.test(username))
      throw bad('Username must be 3–32 characters: letters, digits, "." "_" or "-"')
    if (password.length < 8) throw bad('Password must be at least 8 characters')
  }
  if (!username || !password) throw bad('Username and password are required')
  if (password.length > 200) throw bad('Password is too long')
  return { username, password }
}
