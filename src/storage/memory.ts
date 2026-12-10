import { textOf } from '../domain/parts'
import { indexNodes, subtreeIds } from '../domain/thread'
import type { Chat, MessageNode, Preset } from '../domain/types'
import type { ChatChanges, ChatStore, ExportedChat, SearchHit } from './types'

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** Dates survive a JSON round trip as strings; put them back. */
const chatCopy = (c: Chat): Chat => ({
  ...clone(c),
  createdAt: new Date(c.createdAt),
  updatedAt: new Date(c.updatedAt),
})
const nodeCopy = (n: MessageNode): MessageNode => ({
  ...clone(n),
  createdAt: new Date(n.createdAt),
})

/**
 * In-memory ChatStore with the same behaviour as the server (copies on the way in and out,
 * subtree deletes). Used by tests, and handy as a reference for what the API guarantees.
 */
export class MemoryChatStore implements ChatStore {
  chats = new Map<string, Chat>()
  nodes = new Map<string, MessageNode>()
  presets = new Map<string, Preset>()
  /** Every write call, in order, for tests that assert on ordering or batching. */
  log: string[] = []
  /** Set to make the next calls fail, to simulate an outage. */
  failWith: Error | null = null

  #check(call: string) {
    if (this.failWith) throw this.failWith
    this.log.push(call)
  }

  async listChats() {
    this.#check('listChats')
    return [...this.chats.values()].map(chatCopy)
  }

  async putChat(chat: Chat) {
    this.#check(`putChat:${chat.id}`)
    this.chats.set(chat.id, chatCopy(chat))
  }

  async patchChat(id: string, changes: ChatChanges) {
    this.#check(`patchChat:${id}`)
    const chat = this.chats.get(id)
    if (!chat) throw Object.assign(new Error('Chat not found'), { status: 404 })
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete (chat as unknown as Record<string, unknown>)[key]
      else
        (chat as unknown as Record<string, unknown>)[key] =
          value instanceof Date ? new Date(value) : clone(value)
    }
  }

  async deleteChat(id: string) {
    this.#check(`deleteChat:${id}`)
    this.chats.delete(id)
    for (const [nid, n] of this.nodes) if (n.chatId === id) this.nodes.delete(nid)
  }

  async deleteAllChats() {
    this.#check('deleteAllChats')
    this.chats.clear()
    this.nodes.clear()
  }

  async listNodes(chatId: string) {
    this.#check(`listNodes:${chatId}`)
    return [...this.nodes.values()].filter((n) => n.chatId === chatId).map(nodeCopy)
  }

  async putNode(node: MessageNode) {
    this.#check(`putNode:${node.id}`)
    if (!this.chats.has(node.chatId))
      throw Object.assign(new Error('Chat not found'), { status: 404 })
    this.nodes.set(node.id, nodeCopy(node))
  }

  async putNodes(nodes: MessageNode[]) {
    this.#check(`putNodes:${nodes.length}`)
    for (const node of nodes) this.nodes.set(node.id, nodeCopy(node))
  }

  async deleteNode(id: string) {
    this.#check(`deleteNode:${id}`)
    const node = this.nodes.get(id)
    if (!node) return
    const index = indexNodes(
      [...this.nodes.values()].filter((n) => n.chatId === node.chatId),
    )
    for (const gone of subtreeIds(index, id)) this.nodes.delete(gone)
  }

  async search(query: string, limit: number): Promise<SearchHit[]> {
    this.#check('search')
    const q = query.trim().toLowerCase()
    if (q.length < 2) return []
    const hits: SearchHit[] = []
    for (const n of this.nodes.values()) {
      const text = textOf(n.parts)
      const at = text.toLowerCase().indexOf(q)
      const chat = this.chats.get(n.chatId)
      if (at < 0 || !chat) continue
      hits.push({
        chatId: n.chatId,
        nodeId: n.id,
        title: chat.title,
        snippet: text.slice(Math.max(0, at - 60), at + q.length + 60),
      })
      if (hits.length >= limit) break
    }
    return hits
  }

  async repairInterrupted() {
    this.#check('repairInterrupted')
    for (const node of this.nodes.values()) {
      if (node.status !== 'streaming') continue
      node.status = 'aborted'
      for (const part of node.parts) {
        if (part.type === 'reasoning' && part.durationMs === undefined) {
          part.durationMs = 0
          delete part.startedAt
        }
      }
    }
  }

  async listPresets() {
    this.#check('listPresets')
    return [...this.presets.values()].map(clone)
  }

  async putPreset(preset: Preset) {
    this.#check(`putPreset:${preset.scope}`)
    this.presets.set(preset.scope, clone(preset))
  }

  async deletePreset(scope: string) {
    this.#check(`deletePreset:${scope}`)
    this.presets.delete(scope)
  }

  async exportAll(): Promise<ExportedChat[]> {
    this.#check('exportAll')
    return [...this.chats.values()].map((c) => ({
      ...chatCopy(c),
      nodes: [...this.nodes.values()].filter((n) => n.chatId === c.id).map(nodeCopy),
    }))
  }

  async importChats(chats: ExportedChat[]) {
    this.#check(`importChats:${chats.length}`)
    for (const { nodes, ...chat } of chats) {
      this.chats.set(chat.id, chatCopy(chat))
      for (const node of nodes) this.nodes.set(node.id, nodeCopy(node))
    }
  }
}
