import Dexie from 'dexie'
import { ref } from 'vue'
import { ChatDatabase, DB_NAME } from '../db/schema'
import type { Chat, MessageNode, Preset } from '../domain/types'
import { uuid } from '../domain/uuid'
import { getStore } from '../storage'
import { useChats } from './useChats'
import { usePresets } from './usePresets'
import { plain } from '../storage/plain'

/**
 * Versions before the PostgreSQL backend kept chats in this browser's IndexedDB. The data is left
 * where it is (nothing here deletes it); this copies it to the server once, on request.
 */
export const legacyCount = ref(0)

const DISMISSED_KEY = 'ollama-gui:legacy-import-dismissed'
const COPIED_KEY = 'ollama-gui:legacy-import-copied'

/** Ids (in the old browser database) of chats already copied, so repeating the import is safe. */
function copiedIds(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COPIED_KEY) ?? '[]') as string[])
  } catch {
    return new Set()
  }
}

function rememberCopied(ids: string[]) {
  try {
    localStorage.setItem(COPIED_KEY, JSON.stringify([...copiedIds(), ...ids]))
  } catch {
    // storage unavailable: a repeat import may copy these again
  }
}

export function legacyDismissed() {
  try {
    return localStorage.getItem(DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

export function dismissLegacy() {
  try {
    localStorage.setItem(DISMISSED_KEY, '1')
  } catch {
    // storage unavailable
  }
  legacyCount.value = 0
}

async function open() {
  if (!(await Dexie.exists(DB_NAME))) return null
  return new ChatDatabase()
}

/** Counts chats in the old browser database that aren't on the server yet. Never creates one. */
export async function detectLegacy(): Promise<number> {
  try {
    const db = await open()
    if (!db) return (legacyCount.value = 0)
    try {
      const copied = copiedIds()
      const ids = (await db.conversations.toCollection().primaryKeys()) as string[]
      return (legacyCount.value = ids.filter((id) => !copied.has(id)).length)
    } finally {
      db.close()
    }
  } catch {
    return (legacyCount.value = 0)
  }
}

const BATCH = 25

/**
 * Copies every chat and preset not yet copied to the server, with fresh ids. Each batch is
 * remembered once the server has accepted it, so retrying after a failure or running it again
 * never duplicates chats.
 */
export async function importLegacy(): Promise<number> {
  const db = await open()
  if (!db) return 0
  try {
    const copied = copiedIds()
    const chats: Chat[] = (await db.conversations.toArray()).filter(
      (c) => !copied.has(c.id),
    )
    const presets: Preset[] = await db.presets.toArray()
    const store = getStore()

    for (let i = 0; i < chats.length; i += BATCH) {
      const batch = []
      for (const chat of chats.slice(i, i + BATCH)) {
        const nodes: MessageNode[] = await db.nodes
          .where('chatId')
          .equals(chat.id)
          .toArray()
        const chatId = uuid()
        const ids = new Map(nodes.map((n) => [n.id, uuid()]))
        batch.push({
          ...plain(chat),
          id: chatId,
          activeLeafId: chat.activeLeafId ? (ids.get(chat.activeLeafId) ?? null) : null,
          nodes: nodes.map((n) => ({
            ...plain(n),
            id: ids.get(n.id)!,
            chatId,
            parentId: n.parentId ? (ids.get(n.parentId) ?? null) : null,
          })),
        })
      }
      await store.importChats(batch)
      rememberCopied(chats.slice(i, i + BATCH).map((c) => c.id))
    }
    // Presets are settings, not history: keep any the account already has
    const existing = new Set((await store.listPresets()).map((p) => p.scope))
    for (const preset of presets)
      if (!existing.has(preset.scope)) await store.putPreset(plain(preset))

    await useChats().init()
    await usePresets().loadPresets()
    legacyCount.value = 0
    return chats.length
  } finally {
    db.close()
  }
}
