// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { RateLimiter, Semaphore, hashPassword, verifyPassword } from './auth.ts'
import { createApp } from './app.ts'
import { isDatabaseUnavailable } from './db.ts'
import { loadConfig } from './config.ts'
import {
  HttpError,
  parseChat,
  parseChatPatch,
  parseCredentials,
  parseNode,
  sanitize,
} from './validate.ts'

const uuid = '11111111-1111-4111-8111-111111111111'
const uuid2 = '22222222-2222-4222-8222-222222222222'

describe('passwords', () => {
  it('verifies the right password only, with the cost stored in the hash', async () => {
    const hash = await hashPassword('correct horse', 1024)
    expect(hash.startsWith('scrypt$1024$8$1$')).toBe(true)
    expect(await verifyPassword('correct horse', hash)).toBe(true)
    expect(await verifyPassword('correct horsf', hash)).toBe(false)
    expect(await verifyPassword('x', 'garbage')).toBe(false)
  })

  it('salts every hash', async () => {
    expect(await hashPassword('same', 1024)).not.toBe(await hashPassword('same', 1024))
  })
})

describe('RateLimiter', () => {
  it('blocks after max hits inside the window and recovers after it', () => {
    const limiter = new RateLimiter(3, 1000)
    for (let i = 0; i < 3; i++) limiter.hit('k', 0)
    expect(limiter.blocked('k', 500)).toBe(true)
    expect(limiter.blocked('other', 500)).toBe(false)
    expect(limiter.blocked('k', 1500)).toBe(false)
  })

  it('reset clears a key', () => {
    const limiter = new RateLimiter(1, 1000)
    limiter.hit('k', 0)
    limiter.reset('k')
    expect(limiter.blocked('k', 1)).toBe(false)
  })
})

describe('config', () => {
  it('requires DATABASE_URL and applies defaults', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/)
    const config = loadConfig({ DATABASE_URL: 'postgres://x' })
    expect(config).toMatchObject({
      authEnabled: false,
      allowRegistration: true,
      port: 3001,
      cookieSecure: 'auto',
    })
  })

  it('parses booleans and rejects nonsense', () => {
    expect(
      loadConfig({ DATABASE_URL: 'x', AUTH_ENABLED: 'yes', ALLOW_REGISTRATION: 'off' }),
    ).toMatchObject({
      authEnabled: true,
      allowRegistration: false,
    })
    expect(() => loadConfig({ DATABASE_URL: 'x', AUTH_ENABLED: 'maybe' })).toThrow()
    expect(() => loadConfig({ DATABASE_URL: 'x', PORT: 'abc' })).toThrow(/PORT/)
  })
})

describe('validation', () => {
  const chat = { id: uuid, title: 'T', model: 'm', createdAt: '2026-01-01T00:00:00Z' }

  it('fills defaults for a chat', () => {
    const parsed = parseChat(chat)
    expect(parsed).toMatchObject({
      pinned: false,
      archived: false,
      activeLeafId: null,
      settings: null,
    })
    expect(parsed.updatedAt).toEqual(parsed.createdAt)
  })

  it.each([
    ['non-uuid id', { ...chat, id: 'c1' }],
    ['bad date', { ...chat, createdAt: 'yesterday' }],
    ['array settings', { ...chat, settings: [] }],
  ])('rejects %s', (_, body) => {
    expect(() => parseChat(body)).toThrow(HttpError)
  })

  it('patch only carries the keys sent, and null resets', () => {
    expect(parseChatPatch({ pinned: null, settings: null })).toEqual({
      pinned: false,
      settings: null,
    })
    expect(parseChatPatch({})).toEqual({})
    expect(() => parseChatPatch({ title: null })).toThrow(HttpError)
  })

  it('derives search text from text parts only', () => {
    const node = parseNode({
      id: uuid,
      chatId: uuid2,
      parentId: null,
      role: 'assistant',
      status: 'done',
      createdAt: '2026-01-01T00:00:00Z',
      parts: [
        { type: 'reasoning', text: 'secret thoughts' },
        { type: 'text', text: 'Hello ' },
        { type: 'text', text: 'world' },
      ],
    })
    expect(node.searchText).toBe('Hello world')
  })

  it.each([
    ['bad role', { role: 'admin' }],
    ['bad status', { status: 'weird' }],
    ['parts not an array', { parts: 'x' }],
    ['unknown part type', { parts: [{ type: 'script' }] }],
  ])('rejects a node with %s', (_, extra) => {
    const base = {
      id: uuid,
      chatId: uuid2,
      parentId: null,
      role: 'user',
      status: 'done',
      parts: [],
      createdAt: '2026-01-01T00:00:00Z',
    }
    expect(() => parseNode({ ...base, ...extra })).toThrow(HttpError)
  })

  it('checks credentials strictly only when registering', () => {
    expect(() =>
      parseCredentials({ username: 'ab', password: 'longenough' }, { strict: true }),
    ).toThrow(/Username/)
    expect(() =>
      parseCredentials({ username: 'alice', password: 'short' }, { strict: true }),
    ).toThrow(/Password/)
    expect(
      parseCredentials({ username: ' alice ', password: 'short' }, { strict: false }),
    ).toEqual({
      username: 'alice',
      password: 'short',
    })
    expect(() => parseCredentials({}, { strict: false })).toThrow(HttpError)
  })
})

describe('sanitize', () => {
  it('drops NUL characters and repairs unpaired surrogates, at any depth', () => {
    const dirty = {
      'ti\u0000tle': 'a\u0000b',
      parts: [{ type: 'text', text: 'bad \ud800 and \u0000 chars' }, 7, null, true],
    }
    expect(sanitize(dirty)).toEqual({
      title: 'ab',
      parts: [{ type: 'text', text: 'bad \ufffd and  chars' }, 7, null, true],
    })
  })

  it('leaves clean text, emoji and an escaped "u0000" alone', () => {
    const clean = { a: 'héllo 👋 日本語', b: 'literally \\u0000 text' }
    expect(sanitize(clean)).toEqual(clean)
  })

  it('refuses absurdly deep nesting instead of overflowing the stack', () => {
    let deep: unknown = 'x'
    for (let i = 0; i < 200; i++) deep = { a: deep }
    expect(() => sanitize(deep)).toThrow(HttpError)
  })

  it('shortens an over-long title or model instead of refusing the chat', () => {
    const parsed = parseChat({
      id: uuid,
      title: 'x'.repeat(900),
      model: 'm'.repeat(900),
      createdAt: '2026-01-01T00:00:00Z',
    })
    expect(parsed.title).toHaveLength(500)
    expect(parsed.model).toHaveLength(300)
  })
})

describe('Semaphore', () => {
  it('never runs more than the limit at once, and runs everything', async () => {
    const semaphore = new Semaphore(2)
    let active = 0
    let peak = 0
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        semaphore.run(async () => {
          peak = Math.max(peak, ++active)
          await new Promise((r) => setTimeout(r, 5))
          active--
          return i
        }),
      ),
    )
    expect(peak).toBe(2)
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('releases its slot when a task fails', async () => {
    const semaphore = new Semaphore(1)
    await expect(
      semaphore.run(async () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom')
    expect(await semaphore.run(async () => 'next')).toBe('next')
  })
})

describe('RateLimiter memory', () => {
  it('forgets keys whose attempts have all expired, so attacker-chosen keys cannot pile up', () => {
    const limiter = new RateLimiter(5, 1000)
    for (let i = 0; i < 10_000; i++) limiter.hit(`user-${i}`, 0)
    expect(limiter.size).toBe(10_000)
    limiter.hit('fresh', 5000) // far past the window: everything old is swept
    expect(limiter.size).toBe(1)
  })
})

describe('error classification', () => {
  it.each([
    [{ code: 'ECONNREFUSED' }, true],
    [{ code: '57P01' }, true],
    [{ code: '08006' }, true],
    [{ code: '53300' }, true],
    [new Error('Connection terminated unexpectedly'), true],
    [{ code: '22P05' }, false],
    [{ code: '23505' }, false],
    [new Error('some bug'), false],
    [null, false],
  ])('isDatabaseUnavailable(%j) is %s', (error, expected) => {
    expect(isDatabaseUnavailable(error)).toBe(expected)
  })

  // No database needed: a pool that fails the way a real one does
  const appWith = (error: unknown) =>
    createApp({
      pool: { query: async () => Promise.reject(error) } as never,
      config: loadConfig({ DATABASE_URL: 'postgres://unused' }),
    })
  const status = async (error: unknown) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await appWith(error).request('/_api/chats')
    spy.mockRestore()
    return { status: res.status, retryAfter: res.headers.get('retry-after') }
  }

  it('answers 503 (retry later) when the database is unreachable', async () => {
    expect(
      await status(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    ).toEqual({ status: 503, retryAfter: '5' })
  })

  it('answers 400 (do not retry) for values PostgreSQL cannot store', async () => {
    expect((await status(Object.assign(new Error('x'), { code: '22P05' }))).status).toBe(
      400,
    )
  })

  it('answers a plain 500 for anything else, without leaking details', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await appWith(new Error('secret internals')).request('/_api/chats')
    spy.mockRestore()
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
  })
})
