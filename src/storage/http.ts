import type { Chat, MessageNode, Preset } from '../domain/types'
import { request } from './api'
import type { ChatChanges, ChatStore, ExportedChat, SearchHit } from './types'

type WireChat = Omit<Chat, 'createdAt' | 'updatedAt'> & {
  createdAt: string
  updatedAt: string
}
type WireNode = Omit<MessageNode, 'createdAt'> & { createdAt: string }

const reviveChat = (c: WireChat): Chat => ({
  ...c,
  createdAt: new Date(c.createdAt),
  updatedAt: new Date(c.updatedAt),
})
const reviveNode = (n: WireNode): MessageNode => ({
  ...n,
  createdAt: new Date(n.createdAt),
})

// Keeps one import request well under the server's body limit
const IMPORT_BATCH_BYTES = 16 * 1024 * 1024
const IMPORT_BATCH_CHATS = 50
const NODE_BATCH = 500

export class HttpChatStore implements ChatStore {
  async listChats() {
    return (await request<WireChat[]>('GET', '/chats')).map(reviveChat)
  }

  putChat(chat: Chat) {
    return request('PUT', `/chats/${chat.id}`, chat)
  }

  patchChat(id: string, changes: ChatChanges) {
    // JSON drops undefined, so clearing a field has to be an explicit null
    const body = Object.fromEntries(
      Object.entries(changes).map(([key, value]) => [
        key,
        value === undefined ? null : value,
      ]),
    )
    return request('PATCH', `/chats/${id}`, body)
  }

  deleteChat(id: string) {
    return request('DELETE', `/chats/${id}`)
  }

  deleteAllChats() {
    return request('DELETE', '/chats')
  }

  async listNodes(chatId: string) {
    return (await request<WireNode[]>('GET', `/chats/${chatId}/nodes`)).map(reviveNode)
  }

  putNode(node: MessageNode) {
    return request('PUT', `/nodes/${node.id}`, node)
  }

  async putNodes(nodes: MessageNode[]) {
    for (let i = 0; i < nodes.length; i += NODE_BATCH)
      await request('POST', '/nodes', { nodes: nodes.slice(i, i + NODE_BATCH) })
  }

  deleteNode(id: string) {
    return request('DELETE', `/nodes/${id}`)
  }

  search(query: string, limit: number) {
    return request<SearchHit[]>(
      'GET',
      `/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    )
  }

  async repairInterrupted() {
    await request('POST', '/maintenance/repair-interrupted', {})
  }

  listPresets() {
    return request<Preset[]>('GET', '/presets')
  }

  putPreset(preset: Preset) {
    return request('PUT', '/presets', preset)
  }

  deletePreset(scope: string) {
    return request('DELETE', `/presets?scope=${encodeURIComponent(scope)}`)
  }

  async exportAll() {
    const { chats } = await request<{ chats: (WireChat & { nodes: WireNode[] })[] }>(
      'GET',
      '/maintenance/export',
    )
    return chats.map((c): ExportedChat => ({
      ...reviveChat(c),
      nodes: c.nodes.map(reviveNode),
    }))
  }

  async importChats(chats: ExportedChat[]) {
    let batch: ExportedChat[] = []
    let bytes = 0
    const send = async () => {
      if (!batch.length) return
      await request('POST', '/maintenance/import', { chats: batch })
      batch = []
      bytes = 0
    }
    for (const chat of chats) {
      const size = JSON.stringify(chat).length
      if (
        batch.length &&
        (bytes + size > IMPORT_BATCH_BYTES || batch.length >= IMPORT_BATCH_CHATS)
      )
        await send()
      batch.push(chat)
      bytes += size
    }
    await send()
  }
}
