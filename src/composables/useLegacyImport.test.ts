import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatDatabase, DB_NAME } from '../db/schema'
import type { Chat, MessageNode } from '../domain/types'
import { setStore } from '../storage'
import { MemoryChatStore } from '../storage/memory'
import { useChats } from './useChats'
import { detectLegacy, importLegacy, legacyCount } from './useLegacyImport'
import { usePresets } from './usePresets'
import { writes } from './useStorage'

vi.stubGlobal(
  'fetch',
  vi.fn(async () => new Response('{}')),
)

const store = new MemoryChatStore()
setStore(store)

const at = (n: number) => new Date(n * 1000)
const chat = (id: string, extra: Partial<Chat> = {}): Chat => ({
  id,
  title: id,
  model: 'llama3',
  createdAt: at(1),
  updatedAt: at(2),
  activeLeafId: null,
  ...extra,
})
const node = (
  id: string,
  chatId: string,
  parentId: string | null,
  role: MessageNode['role'],
  text: string,
  n: number,
): MessageNode => ({
  id,
  chatId,
  parentId,
  role,
  parts: [{ type: 'text', text }],
  status: 'done',
  createdAt: at(n),
})

async function seedOldBrowser() {
  const db = new ChatDatabase()
  await db.conversations.bulkAdd([
    chat('old-1', {
      pinned: true,
      activeLeafId: 'a2',
      settings: { systemPrompt: 'Be brief' },
    }),
    chat('old-2', { title: 'Empty one' }),
  ])
  await db.nodes.bulkAdd([
    node('q', 'old-1', null, 'user', 'Question', 1),
    node('a1', 'old-1', 'q', 'assistant', 'First answer', 2),
    node('a2', 'old-1', 'q', 'assistant', 'Second answer', 3),
  ])
  await db.presets.bulkAdd([
    { scope: '', settings: { systemPrompt: 'Old global' } },
    { scope: 'llama3', settings: { think: 'high' } },
  ])
  db.close()
}

beforeEach(async () => {
  localStorage.clear()
  await Dexie.delete(DB_NAME)
  store.chats.clear()
  store.nodes.clear()
  store.presets.clear()
  store.log.length = 0
  legacyCount.value = 0
  useChats().reset()
  usePresets().resetPresets()
  await writes.flush()
})

describe('copying old browser history to the server', () => {
  it('finds nothing, and creates nothing, when this browser never had chats', async () => {
    expect(await detectLegacy()).toBe(0)
    expect(await Dexie.exists(DB_NAME)).toBe(false)
  })

  it('counts the chats waiting to be copied', async () => {
    await seedOldBrowser()
    expect(await detectLegacy()).toBe(2)
    expect(legacyCount.value).toBe(2)
  })

  it('copies chats with new ids, a remapped tree and the same visible branch', async () => {
    await seedOldBrowser()
    expect(await importLegacy()).toBe(2)

    const copied = [...store.chats.values()]
    expect(copied).toHaveLength(2)
    expect(copied.every((c) => !c.id.startsWith('old-'))).toBe(true)

    const first = copied.find((c) => c.pinned)!
    expect(first.settings).toEqual({ systemPrompt: 'Be brief' })
    const nodes = [...store.nodes.values()].filter((n) => n.chatId === first.id)
    expect(nodes).toHaveLength(3)
    const root = nodes.find((n) => n.role === 'user')!
    const second = nodes.find(
      (n) => n.parts[0].type === 'text' && n.parts[0].text === 'Second answer',
    )!
    expect(root.parentId).toBeNull()
    expect(second.parentId).toBe(root.id)
    expect(first.activeLeafId).toBe(second.id)
    expect(nodes.every((n) => n.id !== 'q' && n.id !== 'a1' && n.id !== 'a2')).toBe(true)
    expect(second.createdAt).toEqual(at(3))
  })

  it('loads the copied chats into the app and clears the prompt', async () => {
    await seedOldBrowser()
    await detectLegacy()
    await importLegacy()
    expect(useChats().chats.value).toHaveLength(2)
    expect(legacyCount.value).toBe(0)
  })

  it('keeps presets the account already has instead of overwriting them', async () => {
    await seedOldBrowser()
    store.presets.set('', {
      scope: '',
      settings: { systemPrompt: 'Already on the server' },
    })
    await importLegacy()
    expect(store.presets.get('')!.settings).toEqual({
      systemPrompt: 'Already on the server',
    })
    expect(store.presets.get('llama3')!.settings).toEqual({ think: 'high' })
  })

  it('leaves the browser copy untouched', async () => {
    await seedOldBrowser()
    await importLegacy()
    const db = new ChatDatabase()
    expect(await db.conversations.count()).toBe(2)
    expect(await db.nodes.count()).toBe(3)
    db.close()
  })

  it('does nothing when there is no old database', async () => {
    expect(await importLegacy()).toBe(0)
    expect(store.chats.size).toBe(0)
  })

  it('is safe to repeat: chats already copied are skipped', async () => {
    await seedOldBrowser()
    expect(await importLegacy()).toBe(2)
    expect(await detectLegacy()).toBe(0) // nothing left to offer after a reload either
    expect(await importLegacy()).toBe(0)
    expect(store.chats.size).toBe(2)
  })

  it('after a failure part-way, a retry copies only what is missing', async () => {
    await seedOldBrowser()
    const db = new ChatDatabase()
    await db.conversations.bulkAdd(
      Array.from({ length: 30 }, (_, i) => chat(`bulk-${i}`, { title: `Bulk ${i}` })),
    )
    db.close()
    // The second batch (chats 26-32 of 32) fails once, as if the server dropped
    const real = store.importChats.bind(store)
    let calls = 0
    store.importChats = async (batch) => {
      if (++calls === 2) throw new Error('server went away')
      return real(batch)
    }
    await expect(importLegacy()).rejects.toThrow('server went away')
    expect(store.chats.size).toBe(25)
    expect(await detectLegacy()).toBe(7)

    store.importChats = real
    expect(await importLegacy()).toBe(7)
    expect(store.chats.size).toBe(32)
    expect(new Set([...store.chats.values()].map((c) => c.title)).size).toBe(32)
  })
})
