import type { Chat, MessageNode, Preset } from '../domain/types'

export interface SearchHit {
  chatId: string
  nodeId: string
  title: string
  snippet: string
}

/** Fields of a chat that can change after creation. An `undefined` value clears the field. */
export type ChatChanges = Partial<Omit<Chat, 'id' | 'createdAt'>>

export type ExportedChat = Chat & { nodes: MessageNode[] }

/**
 * Where chats live. The app talks to the PostgreSQL-backed API through HttpChatStore; tests use
 * MemoryChatStore. Every method is a single request: batching, ordering and retries are the
 * write queue's job (see queue.ts).
 */
export interface ChatStore {
  listChats(): Promise<Chat[]>
  /** Creates or replaces a chat. Repeating it is harmless. */
  putChat(chat: Chat): Promise<void>
  patchChat(id: string, changes: ChatChanges): Promise<void>
  deleteChat(id: string): Promise<void>
  deleteAllChats(): Promise<void>

  listNodes(chatId: string): Promise<MessageNode[]>
  /** Creates or replaces a message. */
  putNode(node: MessageNode): Promise<void>
  putNodes(nodes: MessageNode[]): Promise<void>
  /** Deletes a message and everything below it. */
  deleteNode(id: string): Promise<void>

  search(query: string, limit: number): Promise<SearchHit[]>
  /** Marks replies left in the `streaming` state by a closed tab as aborted. */
  repairInterrupted(): Promise<void>

  listPresets(): Promise<Preset[]>
  putPreset(preset: Preset): Promise<void>
  deletePreset(scope: string): Promise<void>

  exportAll(): Promise<ExportedChat[]>
  importChats(chats: ExportedChat[]): Promise<void>
}
