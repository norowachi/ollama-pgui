import { HttpChatStore } from './http'
import type { ChatStore } from './types'

let current: ChatStore = new HttpChatStore()

export const getStore = () => current

/** Swaps the storage backend. Tests use this to run against MemoryChatStore. */
export function setStore(store: ChatStore) {
  current = store
}

export type { ChatChanges, ChatStore, ExportedChat, SearchHit } from './types'
