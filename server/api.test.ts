// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  TEST_DATABASE_URL,
  browser,
  chatBody,
  id,
  nodeBody,
  startTestServer,
  type TestServer,
} from './testing.ts'

describe.skipIf(!TEST_DATABASE_URL)('API (single-user mode)', () => {
  let server: TestServer
  let api: ReturnType<typeof browser>
  beforeAll(async () => {
    server = await startTestServer()
    api = browser(server)
  })
  afterAll(() => server.close())

  it('reports that accounts are off, and needs no sign-in', async () => {
    const me = await api.get('/auth/me')
    expect(me.json).toEqual({ authEnabled: false, allowRegistration: false, user: null })
    expect((await api.get('/chats')).status).toBe(200)
    expect((await api.post('/auth/login', { username: 'a', password: 'b' })).status).toBe(
      404,
    )
  })

  it('creates, lists, patches and deletes a chat', async () => {
    const c = id()
    expect((await api.put(`/chats/${c}`, chatBody(c))).status).toBe(204)
    // Repeating the same request is harmless (retries)
    expect((await api.put(`/chats/${c}`, chatBody(c))).status).toBe(204)
    expect((await api.get('/chats')).json.map((x: any) => x.id)).toContain(c)

    const n = id()
    await api.put(`/nodes/${n}`, nodeBody(n, c, null))
    await api.patch(`/chats/${c}`, { pinned: true, activeLeafId: n, title: 'Renamed' })
    let chat = (await api.get('/chats')).json.find((x: any) => x.id === c)
    expect(chat).toMatchObject({ pinned: true, activeLeafId: n, title: 'Renamed' })
    expect(chat).not.toHaveProperty('archived')

    // null clears, and absent optional fields are omitted from the response
    await api.patch(`/chats/${c}`, { pinned: null, activeLeafId: null })
    chat = (await api.get('/chats')).json.find((x: any) => x.id === c)
    expect(chat).not.toHaveProperty('pinned')
    expect(chat.activeLeafId).toBeNull()

    expect((await api.delete(`/chats/${c}`)).status).toBe(204)
    expect((await api.get(`/chats/${c}/nodes`)).json).toEqual([])
    expect((await api.patch(`/chats/${c}`, { title: 'x' })).status).toBe(404)
  })

  it('stores chat settings and node parts/meta as JSON', async () => {
    const c = id()
    const n = id()
    const settings = {
      systemPrompt: 'Be brief',
      think: 'high',
      options: { temperature: 0.2 },
    }
    await api.put(`/chats/${c}`, chatBody(c, { settings, titleGenerated: true }))
    const parts = [
      { type: 'reasoning', text: 'hm', durationMs: 5 },
      { type: 'text', text: 'Answer' },
      { type: 'file', mediaType: 'image/png', name: 'a.png', data: 'QUJD' },
    ]
    await api.put(
      `/nodes/${n}`,
      nodeBody(n, c, null, {
        role: 'assistant',
        parts,
        meta: { model: 'm', evalTokens: 3 },
      }),
    )
    const chat = (await api.get('/chats')).json.find((x: any) => x.id === c)
    expect(chat.settings).toEqual(settings)
    expect(chat.titleGenerated).toBe(true)
    const [node] = (await api.get(`/chats/${c}/nodes`)).json
    expect(node.parts).toEqual(parts)
    expect(node.meta).toEqual({ model: 'm', evalTokens: 3 })
    expect(node.createdAt).toBe('2026-12-01T10:00:01.000Z')
  })

  it('updates a streaming message in place', async () => {
    const c = id()
    const n = id()
    await api.put(`/chats/${c}`, chatBody(c))
    await api.put(
      `/nodes/${n}`,
      nodeBody(n, c, null, { role: 'assistant', status: 'streaming', parts: [] }),
    )
    await api.put(
      `/nodes/${n}`,
      nodeBody(n, c, null, {
        role: 'assistant',
        status: 'done',
        parts: [{ type: 'text', text: 'Final' }],
      }),
    )
    const nodes = (await api.get(`/chats/${c}/nodes`)).json
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toMatchObject({
      status: 'done',
      parts: [{ type: 'text', text: 'Final' }],
    })
  })

  it('deleting a message deletes its whole subtree and nothing else', async () => {
    const c = id()
    const [root, a, a1, b] = [id(), id(), id(), id()]
    await api.put(`/chats/${c}`, chatBody(c))
    await api.post('/nodes', {
      nodes: [
        nodeBody(root, c, null),
        nodeBody(a, c, root),
        nodeBody(a1, c, a),
        nodeBody(b, c, root),
      ],
    })
    await api.delete(`/nodes/${a}`)
    const left = (await api.get(`/chats/${c}/nodes`)).json.map((n: any) => n.id)
    expect(left.sort()).toEqual([root, b].sort())
  })

  it('accepts a bulk insert whose children come before their parents', async () => {
    const c = id()
    const [root, child] = [id(), id()]
    await api.put(`/chats/${c}`, chatBody(c))
    const res = await api.post('/nodes', {
      nodes: [nodeBody(child, c, root), nodeBody(root, c, null)],
    })
    expect(res.status).toBe(204)
  })

  it('rejects a message whose parent is missing or in another chat', async () => {
    const [c1, c2, p, n] = [id(), id(), id(), id()]
    await api.put(`/chats/${c1}`, chatBody(c1))
    await api.put(`/chats/${c2}`, chatBody(c2))
    await api.put(`/nodes/${p}`, nodeBody(p, c1, null))
    expect((await api.put(`/nodes/${n}`, nodeBody(n, c2, p))).status).toBe(409)
    expect((await api.put(`/nodes/${id()}`, nodeBody(id(), c2, id()))).status).toBe(400) // id mismatch
    const orphan = id()
    expect((await api.put(`/nodes/${orphan}`, nodeBody(orphan, c2, id()))).status).toBe(
      409,
    )
  })

  it('refuses nodes for a chat that does not exist', async () => {
    const n = id()
    expect((await api.put(`/nodes/${n}`, nodeBody(n, id(), null))).status).toBe(404)
  })

  it('validates input and the content type', async () => {
    expect((await api.put(`/chats/${id()}`, { id: 'nope' })).status).toBe(400)
    expect(
      (
        await api.raw('PUT', `/chats/${id()}`, undefined, {
          'Content-Type': 'text/plain',
        })
      ).status,
    ).toBe(415)
    expect(
      (await api.raw('POST', '/nodes', undefined, { 'Content-Type': 'application/json' }))
        .status,
    ).toBe(400)
    expect((await api.get('/chats/not-a-uuid/nodes')).status).toBe(400)
    expect((await api.get('/nowhere')).status).toBe(404)
  })

  it('searches message text, escaping wildcards, and returns snippets', async () => {
    const c = id()
    const n = id()
    await api.put(`/chats/${c}`, chatBody(c, { title: 'Search me' }))
    const long = `${'filler '.repeat(30)}the 100% unique_marker is here${' padding'.repeat(30)}`
    await api.put(
      `/nodes/${n}`,
      nodeBody(n, c, null, {
        parts: [
          { type: 'text', text: long },
          { type: 'reasoning', text: 'hiddenthought' },
        ],
      }),
    )

    const hit = (await api.get('/search?q=UNIQUE_marker')).json
    expect(hit).toHaveLength(1)
    expect(hit[0]).toMatchObject({ chatId: c, nodeId: n, title: 'Search me' })
    expect(hit[0].snippet.startsWith('…')).toBe(true)
    expect(hit[0].snippet.endsWith('…')).toBe(true)
    expect(hit[0].snippet).toContain('100% unique_marker')

    expect((await api.get('/search?q=100%25%20unique')).json).toHaveLength(1)
    // % and _ are literals, not wildcards
    expect((await api.get('/search?q=1%25%25%20u')).json).toHaveLength(0)
    expect((await api.get('/search?q=unique.marker')).json).toHaveLength(0)
    expect((await api.get('/search?q=hiddenthought')).json).toHaveLength(0)
    expect((await api.get('/search?q=a')).json).toEqual([])
  })

  it('stores text containing NUL or unpaired surrogates instead of failing (and blocking saves)', async () => {
    const c = id()
    const n = id()
    await api.put(`/chats/${c}`, chatBody(c, { title: 'nul\u0000title' }))
    const res = await api.put(
      `/nodes/${n}`,
      nodeBody(n, c, null, {
        parts: [{ type: 'text', text: 'binary\u0000data \ud800 end sentinelword' }],
        meta: { note: 'a\u0000b' },
      }),
    )
    expect(res.status).toBe(204)
    const [node] = (await api.get(`/chats/${c}/nodes`)).json
    expect(node.parts[0].text).toBe('binarydata \ufffd end sentinelword')
    expect(node.meta).toEqual({ note: 'ab' })
    expect((await api.get('/chats')).json.find((x: any) => x.id === c).title).toBe(
      'niltitle'.replace('nil', 'nul'),
    )
    expect((await api.get('/search?q=sentinelword')).json).toHaveLength(1)
    expect((await api.patch(`/chats/${c}`, { title: 'x\u0000y' })).status).toBe(204)
  })

  it('shortens an over-long title rather than rejecting the chat', async () => {
    const c = id()
    expect(
      (await api.put(`/chats/${c}`, chatBody(c, { title: 'T'.repeat(800) }))).status,
    ).toBe(204)
    expect(
      (await api.get('/chats')).json.find((x: any) => x.id === c).title,
    ).toHaveLength(500)
  })

  it('repairs replies cut off mid-stream', async () => {
    const c = id()
    const n = id()
    await api.put(`/chats/${c}`, chatBody(c))
    await api.put(
      `/nodes/${n}`,
      nodeBody(n, c, null, {
        role: 'assistant',
        status: 'streaming',
        parts: [
          { type: 'reasoning', text: 'x', startedAt: 123 },
          { type: 'text', text: 'Part' },
        ],
      }),
    )
    expect(
      (await api.post('/maintenance/repair-interrupted')).json.repaired,
    ).toBeGreaterThanOrEqual(1)
    const [node] = (await api.get(`/chats/${c}/nodes`)).json
    expect(node.status).toBe('aborted')
    expect(node.parts[0]).toEqual({ type: 'reasoning', text: 'x', durationMs: 0 })
    expect(node.parts[1].text).toBe('Part')
    expect((await api.post('/maintenance/repair-interrupted')).json.repaired).toBe(0)
  })

  it('stores presets, including the global scope (empty string)', async () => {
    await api.put('/presets', { scope: '', settings: { systemPrompt: 'Global' } })
    await api.put('/presets', {
      scope: 'llama3',
      settings: { options: { temperature: 1 } },
    })
    await api.put('/presets', {
      scope: 'llama3',
      settings: { options: { temperature: 0.5 } },
    })
    let presets = (await api.get('/presets')).json
    expect(presets).toHaveLength(2)
    expect(presets.find((p: any) => p.scope === '')).toEqual({
      scope: '',
      settings: { systemPrompt: 'Global' },
    })
    expect(
      presets.find((p: any) => p.scope === 'llama3').settings.options.temperature,
    ).toBe(0.5)
    await api.delete('/presets?scope=')
    presets = (await api.get('/presets')).json
    expect(presets.map((p: any) => p.scope)).toEqual(['llama3'])
    await api.delete('/presets?scope=llama3')
  })

  it('exports and imports whole chats atomically', async () => {
    const c = id()
    const [n1, n2] = [id(), id()]
    await api.put(`/chats/${c}`, chatBody(c, { title: 'To export', pinned: true }))
    await api.post('/nodes', {
      nodes: [nodeBody(n1, c, null), nodeBody(n2, c, n1, { role: 'assistant' })],
    })

    const exported = (await api.get('/maintenance/export')).json
    const original = exported.chats.find((x: any) => x.id === c)
    expect(original).toMatchObject({ title: 'To export', pinned: true })
    expect(original.nodes.map((n: any) => n.id)).toEqual([n1, n2])

    // Re-key and import
    const c2 = id()
    const [m1, m2] = [id(), id()]
    const copy = {
      ...original,
      id: c2,
      nodes: [
        { ...original.nodes[0], id: m1, chatId: c2 },
        { ...original.nodes[1], id: m2, chatId: c2, parentId: m1 },
      ],
    }
    expect((await api.post('/maintenance/import', { chats: [copy] })).json).toEqual({
      imported: 1,
    })
    expect((await api.get(`/chats/${c2}/nodes`)).json).toHaveLength(2)

    // One bad chat fails the whole request and leaves nothing behind
    const c3 = id()
    const bad = {
      ...copy,
      id: c3,
      nodes: [{ ...copy.nodes[0], id: id(), chatId: c3, role: 'nope' }],
    }
    expect(
      (
        await api.post('/maintenance/import', {
          chats: [{ ...copy, id: id(), nodes: [] }, bad],
        })
      ).status,
    ).toBe(400)
    expect((await api.get('/chats')).json.some((x: any) => x.id === c3)).toBe(false)
  })

  it("deletes all of a user's chats", async () => {
    const c = id()
    await api.put(`/chats/${c}`, chatBody(c))
    expect((await api.delete('/chats')).status).toBe(204)
    expect((await api.get('/chats')).json).toEqual([])
  })
})

describe.skipIf(!TEST_DATABASE_URL)('API (accounts enabled)', () => {
  let server: TestServer
  beforeAll(async () => {
    server = await startTestServer({ AUTH_ENABLED: 'true' })
  })
  afterAll(() => server.close())

  const creds = (username: string, password = 'correct horse') => ({ username, password })

  it('locks the data routes until you sign in', async () => {
    const anon = browser(server)
    for (const path of ['/chats', '/search?q=hello', '/presets', '/maintenance/export'])
      expect((await anon.get(path)).status).toBe(401)
    expect((await anon.put(`/chats/${id()}`, chatBody(id()))).status).toBe(401)
    expect((await anon.get('/health')).status).toBe(200)
    expect((await anon.get('/auth/me')).json).toEqual({
      authEnabled: true,
      allowRegistration: true,
      user: null,
    })
    expect((await anon.get('/auth/check')).status).toBe(401)
  })

  it('registers, sets a hardened session cookie, and lets you in', async () => {
    const alice = browser(server)
    const res = await alice.post('/auth/register', creds('Alice'))
    expect(res.status).toBe(201)
    expect(res.json.user.username).toBe('Alice')
    const cookie = res.headers.get('set-cookie')!
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/SameSite=Lax/i)
    expect(cookie).not.toMatch(/Secure/i) // plain-http request
    expect((await alice.get('/auth/me')).json.user.username).toBe('Alice')
    expect((await alice.get('/auth/check')).status).toBe(204)
    expect((await alice.get('/chats')).status).toBe(200)
  })

  it('marks the cookie Secure behind an HTTPS proxy', async () => {
    const res = await browser(server).raw('POST', '/auth/register', creds('proxied'), {
      'X-Forwarded-Proto': 'https',
    })
    expect(res.headers.get('set-cookie')).toMatch(/Secure/i)
  })

  it('rejects weak credentials and duplicate usernames (case-insensitive)', async () => {
    const b = browser(server)
    expect((await b.post('/auth/register', creds('x'))).status).toBe(400)
    expect((await b.post('/auth/register', creds('carol', 'short'))).status).toBe(400)
    expect((await b.post('/auth/register', creds('dupe'))).status).toBe(201)
    expect((await browser(server).post('/auth/register', creds('DUPE'))).status).toBe(409)
    expect((await browser(server).post('/auth/register', creds('local'))).status).toBe(
      409,
    )
  })

  it('signs in with the right password only', async () => {
    await browser(server).post('/auth/register', creds('bob'))
    const b = browser(server)
    expect((await b.post('/auth/login', creds('bob', 'wrong password'))).status).toBe(401)
    expect((await b.post('/auth/login', creds('nobody'))).status).toBe(401)
    expect((await b.get('/chats')).status).toBe(401)
    expect((await b.post('/auth/login', creds('BOB'))).status).toBe(200)
    expect((await b.get('/chats')).status).toBe(200)
  })

  it('logout ends the session on the server, not just in the browser', async () => {
    const b = browser(server)
    await b.post('/auth/register', creds('dave'))
    const stolen = new Map(b.jar)
    expect((await b.post('/auth/logout')).status).toBe(204)
    expect((await b.get('/chats')).status).toBe(401)
    const replay = browser(server)
    for (const [k, v] of stolen) replay.jar.set(k, v)
    expect((await replay.get('/chats')).status).toBe(401)
  })

  it('expired sessions are refused', async () => {
    const b = browser(server)
    await b.post('/auth/register', creds('erin'))
    await server.pool.query(
      `update sessions set expires_at = now() - interval '1 minute'`,
    )
    expect((await b.get('/chats')).status).toBe(401)
  })

  it("keeps every user's data private", async () => {
    const alice = browser(server)
    const mallory = browser(server)
    await alice.post('/auth/register', creds('alice2'))
    await mallory.post('/auth/register', creds('mallory'))

    const [c, n] = [id(), id()]
    await alice.put(`/chats/${c}`, chatBody(c, { title: 'Alice private' }))
    await alice.put(
      `/nodes/${n}`,
      nodeBody(n, c, null, { parts: [{ type: 'text', text: 'alice secret words' }] }),
    )
    await alice.put('/presets', { scope: '', settings: { systemPrompt: 'alice prompt' } })

    // Mallory can't see any of it...
    expect((await mallory.get('/chats')).json.some((x: any) => x.id === c)).toBe(false)
    expect((await mallory.get(`/chats/${c}/nodes`)).json).toEqual([])
    expect((await mallory.get('/search?q=secret words')).json).toEqual([])
    expect((await mallory.get('/presets')).json).toEqual([])
    expect(JSON.stringify((await mallory.get('/maintenance/export')).json)).not.toContain(
      'alice',
    )
    // ...or change it
    expect((await mallory.patch(`/chats/${c}`, { title: 'pwned' })).status).toBe(404)
    expect(
      (await mallory.put(`/chats/${c}`, chatBody(c, { title: 'pwned' }))).status,
    ).toBe(409)
    expect((await mallory.put(`/nodes/${n}`, nodeBody(n, c, null))).status).toBe(404)
    const mine = id()
    await mallory.put(`/chats/${mine}`, chatBody(mine))
    expect((await mallory.put(`/nodes/${n}`, nodeBody(n, mine, null))).status).toBe(409)
    await mallory.delete(`/chats/${c}`)
    await mallory.delete(`/nodes/${n}`)
    await mallory.delete('/chats')
    expect((await mallory.post('/maintenance/repair-interrupted')).status).toBe(200)

    const chats = (await alice.get('/chats')).json
    expect(chats.find((x: any) => x.id === c).title).toBe('Alice private')
    expect((await alice.get(`/chats/${c}/nodes`)).json).toHaveLength(1)
    expect((await alice.get('/presets')).json).toHaveLength(1)
  })

  it('rate limits repeated failed logins per account', async () => {
    await browser(server).post('/auth/register', creds('frank'))
    const b = browser(server)
    for (let i = 0; i < 10; i++)
      expect((await b.post('/auth/login', creds('frank', 'bad password'))).status).toBe(
        401,
      )
    // Even the right password is refused while locked out
    expect((await b.post('/auth/login', creds('frank'))).status).toBe(429)
  })
})

describe.skipIf(!TEST_DATABASE_URL)('API (accounts, registration closed)', () => {
  let server: TestServer
  beforeAll(async () => {
    server = await startTestServer({ AUTH_ENABLED: 'true', ALLOW_REGISTRATION: 'false' })
  })
  afterAll(() => server.close())

  it('refuses sign-ups and says so', async () => {
    const b = browser(server)
    expect((await b.get('/auth/me')).json.allowRegistration).toBe(false)
    expect(
      (
        await b.post('/auth/register', {
          username: 'newcomer',
          password: 'long enough pw',
        })
      ).status,
    ).toBe(403)
  })
})

describe.skipIf(!TEST_DATABASE_URL)('switching accounts on after single-user use', () => {
  it('the first account adopts the existing history; the second starts empty', async () => {
    // Phase 1: single-user mode creates data
    const single = await startTestServer()
    const open = browser(single)
    const c = id()
    await open.put(`/chats/${c}`, chatBody(c, { title: 'From before accounts' }))
    await open.put('/presets', { scope: '', settings: { systemPrompt: 'kept' } })
    const n = id()
    await open.put(`/nodes/${n}`, nodeBody(n, c, null))

    // Phase 2: same database, accounts on
    const accounts = {
      pool: single.pool,
      config: { ...single.config, authEnabled: true },
    }
    const { createApp } = await import('./app.ts')
    const server = { ...single, ...accounts, app: createApp(accounts) } as TestServer

    const first = browser(server)
    await first.post('/auth/register', { username: 'owner', password: 'long enough pw' })
    expect((await first.get('/chats')).json.map((x: any) => x.title)).toEqual([
      'From before accounts',
    ])
    expect((await first.get(`/chats/${c}/nodes`)).json).toHaveLength(1)
    expect((await first.get('/presets')).json).toEqual([
      { scope: '', settings: { systemPrompt: 'kept' } },
    ])

    const second = browser(server)
    await second.post('/auth/register', { username: 'guest', password: 'long enough pw' })
    expect((await second.get('/chats')).json).toEqual([])
    await single.close()
  })
})
