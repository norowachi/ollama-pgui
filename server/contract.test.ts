// Runs the real browser-side storage code against the real API and a real PostgreSQL.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { useChats } from '../src/composables/useChats'
import { writes } from '../src/composables/useStorage'
import { usePresets } from '../src/composables/usePresets'
import { exportAll, importData } from '../src/composables/useTransfer'
import { textOf } from '../src/domain/parts'
import { uuid } from '../src/domain/uuid'
import { setStore } from '../src/storage'
import { HttpChatStore } from '../src/storage/http'
import { TEST_DATABASE_URL, startTestServer, type TestServer } from './testing.ts'

describe.skipIf(!TEST_DATABASE_URL)('browser storage ↔ API contract', () => {
  let server: TestServer
  const chats = useChats()
  const store = new HttpChatStore()

  beforeAll(async () => {
    server = await startTestServer()
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      const target = new URL(url, 'http://localhost')
      return Promise.resolve(server.app.request(target.pathname + target.search, init))
    })
    setStore(store)
  })
  afterAll(async () => {
    vi.unstubAllGlobals()
    await server.close()
  })

  const node = (
    chatId: string,
    parentId: string | null,
    role: 'user' | 'assistant',
    text: string,
    at: number,
  ) => ({
    id: uuid(),
    chatId,
    parentId,
    role,
    parts: [{ type: 'text' as const, text }],
    status: 'done' as const,
    createdAt: new Date(at),
  })

  it('survives a "reload": chats, branches and settings come back identical', async () => {
    await chats.init()
    const chat = chats.createChat('llama3', 'Persistence')
    const q = await chats.addNode(node(chat.id, null, 'user', 'Question', 1000))
    const a1 = await chats.addNode(node(chat.id, q.id, 'assistant', 'Answer one', 2000))
    const a2 = await chats.addNode(node(chat.id, q.id, 'assistant', 'Answer two', 3000))
    await chats.setLeaf(chat.id, a2.id)
    await chats.setChatSettings(chat.id, {
      systemPrompt: 'Be brief',
      options: { temperature: 0.3 },
    })
    await chats.togglePin(chat.id)
    // Streaming-style repeated saves of the same message
    for (const t of ['Ans', 'Answer', 'Answer two!']) {
      a2.parts = [{ type: 'text', text: t }]
      await chats.saveNode(a2)
    }
    await writes.flush()
    expect(writes.state.pending).toBe(0)

    chats.reset() // everything in memory is gone; only the server remembers
    await chats.init()
    const [loaded] = chats.chats.value.filter((c) => c.id === chat.id)
    expect(loaded).toMatchObject({
      title: 'Persistence',
      model: 'llama3',
      pinned: true,
      activeLeafId: a2.id,
    })
    expect(loaded.createdAt).toBeInstanceOf(Date)
    expect(loaded.settings).toEqual({
      systemPrompt: 'Be brief',
      options: { temperature: 0.3 },
    })
    await chats.openChat(chat.id)
    expect(chats.activeThread.value.map((n) => textOf(n.parts))).toEqual([
      'Question',
      'Answer two!',
    ])
    expect(chats.activeIndex.value.children.get(q.id)).toHaveLength(2)
    expect(chats.activeThread.value[1].createdAt.getTime()).toBe(3000)

    // Clearing optional fields really clears them on the server
    await chats.togglePin(chat.id)
    await chats.setChatSettings(chat.id, undefined)
    await writes.flush()
    chats.reset()
    await chats.init()
    const again = chats.getChat(chat.id)!
    expect(again.pinned).toBeUndefined()
    expect(again.settings).toBeUndefined()
    expect(a1.id).toBeTruthy()
  })

  it('deleting a branch removes its subtree on the server', async () => {
    const chat = chats.createChat('m', 'Branches')
    const q = await chats.addNode(node(chat.id, null, 'user', 'Q', 1))
    const a = await chats.addNode(node(chat.id, q.id, 'assistant', 'A', 2))
    const follow = await chats.addNode(node(chat.id, a.id, 'user', 'Follow-up', 3))
    await chats.setLeaf(chat.id, follow.id)
    await writes.flush()
    await chats.deleteBranch(chat.id, a.id)
    await writes.flush()
    const remaining = await store.listNodes(chat.id)
    expect(remaining.map((n) => n.id)).toEqual([q.id])
    expect(chats.getChat(chat.id)!.activeLeafId).toBe(q.id)
  })

  it('deleting a chat before its saves were sent leaves nothing behind', async () => {
    const chat = chats.createChat('m', 'Short lived')
    await chats.addNode(node(chat.id, null, 'user', 'doomed', 1))
    await chats.deleteChat(chat.id) // no flush in between
    await writes.flush()
    expect((await store.listChats()).some((c) => c.id === chat.id)).toBe(false)
    expect(await store.listNodes(chat.id)).toEqual([])
  })

  it('searches on the server, including a message sent a moment ago', async () => {
    const chat = chats.createChat('m', 'Searchable')
    await chats.addNode(node(chat.id, null, 'user', 'where is the zebracrossing', 1))
    const hits = await chats.searchMessages('zebracross')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ chatId: chat.id, title: 'Searchable' })
  })

  it('branching to a new chat copies the path with new ids', async () => {
    const chat = chats.createChat('m', 'Origin')
    const q = await chats.addNode(node(chat.id, null, 'user', 'Q', 1))
    const a = await chats.addNode(node(chat.id, q.id, 'assistant', 'A', 2))
    await chats.setLeaf(chat.id, a.id)
    await chats.branchToNewChat(chat.id, a.id)
    await writes.flush()
    const branch = chats.activeChat.value!
    expect(branch.title).toBe('Origin (branch)')
    const stored = await store.listNodes(branch.id)
    expect(stored.map((n) => textOf(n.parts))).toEqual(['Q', 'A'])
    expect(stored.every((n) => n.id !== q.id && n.id !== a.id)).toBe(true)
  })

  it('exports and imports through the server', async () => {
    const before = (await exportAll()).chats.length
    const file = JSON.parse(JSON.stringify(await exportAll()))
    expect(await importData(file)).toBe(before)
    expect((await exportAll()).chats).toHaveLength(before * 2)
  })

  it('stores presets and keeps the global scope', async () => {
    const presets = usePresets()
    await presets.savePreset('', { systemPrompt: 'Global prompt' })
    await presets.savePreset('llama3', { think: 'high' })
    await writes.flush()
    presets.resetPresets()
    await presets.loadPresets()
    expect(presets.globalPreset()).toEqual({ systemPrompt: 'Global prompt' })
    expect(presets.modelPreset('llama3')).toEqual({ think: 'high' })
    await presets.savePreset('llama3', {}) // emptied → deleted
    await writes.flush()
    presets.resetPresets()
    await presets.loadPresets()
    expect(presets.modelPreset('llama3')).toBeUndefined()
  })

  it('keeps saves queued while the server is down, then sends them in order', async () => {
    const chat = chats.createChat('m', 'Offline')
    await chats.addNode(node(chat.id, null, 'user', 'written offline', 1))
    // Pretend the network dropped before anything was sent
    const real = globalThis.fetch
    let down = true
    vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) =>
      down ? Promise.reject(new TypeError('Failed to fetch')) : real(...args),
    )
    await chats.renameChat(chat.id, 'Renamed offline')
    await new Promise((r) => setTimeout(r, 50))
    down = false
    writes.retryNow()
    await writes.flush()
    const [saved] = (await store.listChats()).filter((c) => c.id === chat.id)
    expect(saved.title).toBe('Renamed offline')
    expect((await store.listNodes(chat.id)).map((n) => textOf(n.parts))).toEqual([
      'written offline',
    ])
  })
})
