import { useLocalStorage } from '@vueuse/core'
import { computed, reactive, ref } from 'vue'
import {
  activePath,
  indexNodes,
  newestLeaf,
  subtreeIds,
  type ThreadIndex,
} from '../domain/thread'
import type { Chat, GenerationSettings, MessageNode } from '../domain/types'
import { uuid } from '../domain/uuid'
import { getStore, type ChatChanges, type SearchHit } from '../storage'
import { plain } from '../storage/plain'
import { currentModel } from './useSettings'
import { writes } from './useStorage'
import { errorMessage, toast } from './useToasts'

export type { SearchHit }

const chats = ref<Chat[]>([])
/** Empty string means the unsaved "new chat" draft; a chat row is created on first send. */
const activeChatId = useLocalStorage('ollama-gui:active-chat', '')
/** Loaded message nodes per chat. Generation mutates these objects in place. */
const nodeCache = reactive(new Map<string, Map<string, MessageNode>>())
const loaded = ref(false)
/** Why the chat list could not be loaded from the server, if it couldn't. */
const loadError = ref<string | null>(null)
/** Settings picked in the composer before the draft chat exists (e.g. the think toggle). */
const draftSettings = ref<GenerationSettings | undefined>()

const activeChat = computed(
  () => chats.value.find((c) => c.id === activeChatId.value) ?? null,
)

const activeIndex = computed<ThreadIndex>(() => {
  const nodes = nodeCache.get(activeChatId.value)
  return indexNodes(nodes ? nodes.values() : [])
})

const activeThread = computed(() =>
  activePath(activeIndex.value, activeChat.value?.activeLeafId ?? null),
)

/** Model for the next message: the active chat's model, or the global pick for a draft. */
const activeModel = computed(() => activeChat.value?.model || currentModel.value)

type DeleteHook = (chatId: string | null) => void
const deleteHooks: DeleteHook[] = []
/** Called before a chat (or, with null, every chat) is deleted. Generation uses it to stop streams. */
function onBeforeDelete(hook: DeleteHook) {
  deleteHooks.push(hook)
}

async function init() {
  loadError.value = null
  try {
    // Don't read a stale list while our own writes are still on their way
    await writes.flush(2000)
    const store = getStore()
    await store.repairInterrupted()
    const rows = await store.listChats()
    chats.value = rows
    if (activeChatId.value && !rows.some((c) => c.id === activeChatId.value))
      activeChatId.value = ''
    if (activeChatId.value) await ensureNodes(activeChatId.value)
    loaded.value = true
  } catch (error) {
    loadError.value = errorMessage(error)
    throw error
  }
}

/** Forgets everything in memory without touching the server: sign-out, or a different user. */
function reset() {
  for (const hook of deleteHooks) hook(null)
  chats.value = []
  nodeCache.clear()
  dirty.clear()
  draftSettings.value = undefined
  activeChatId.value = ''
  loaded.value = false
  loadError.value = null
}

async function ensureNodes(chatId: string) {
  if (nodeCache.has(chatId)) return nodeCache.get(chatId)!
  const rows = await getStore().listNodes(chatId)
  nodeCache.set(chatId, new Map(rows.map((n) => [n.id, n])))
  return nodeCache.get(chatId)!
}

function getChat(chatId: string) {
  return chats.value.find((c) => c.id === chatId)
}

function chatIndex(chatId: string): ThreadIndex {
  const nodes = nodeCache.get(chatId)
  return indexNodes(nodes ? nodes.values() : [])
}

/** Root-to-leaf path currently shown for a chat. */
function chatPath(chatId: string) {
  return activePath(chatIndex(chatId), getChat(chatId)?.activeLeafId ?? null)
}

/** Live (reactive) node from the cache. */
function getNode(chatId: string, nodeId: string) {
  return nodeCache.get(chatId)?.get(nodeId)
}

async function openChat(chatId: string) {
  try {
    await ensureNodes(chatId)
  } catch (error) {
    toast(`Could not open chat: ${errorMessage(error)}`, 'error')
    return
  }
  draftSettings.value = undefined
  activeChatId.value = chatId
  const chat = getChat(chatId)
  if (chat?.model) currentModel.value = chat.model
}

function newChat() {
  if (activeChatId.value) draftSettings.value = undefined
  activeChatId.value = ''
}

// --- Persistence -------------------------------------------------------------------------
// State changes in memory first; the save is queued and reads the latest state when it runs.

/** Per chat, the fields changed since they were last sent, with a mark to detect re-edits. */
const dirty = new Map<string, Map<keyof Chat, number>>()
let mark = 0

/** Saves only the fields that changed, so another tab's edit to a different field survives. */
function persistChat(chatId: string, fields: (keyof Chat)[]) {
  let marks = dirty.get(chatId)
  if (!marks) dirty.set(chatId, (marks = new Map()))
  for (const field of fields) marks.set(field, ++mark)
  writes.enqueue(`chat:patch:${chatId}`, () => sendChatPatch(chatId), chatId)
}

async function sendChatPatch(chatId: string) {
  const chat = getChat(chatId)
  const marks = dirty.get(chatId)
  if (!chat || !marks?.size) return
  const sent = new Map(marks)
  const changes: Record<string, unknown> = {}
  for (const field of sent.keys()) changes[field] = chat[field]
  await getStore().patchChat(chatId, changes as ChatChanges)
  // A field edited again while the request was out keeps its newer mark and goes out next time
  for (const [field, sentMark] of sent)
    if (marks.get(field) === sentMark) marks.delete(field)
}

function persistNode(chatId: string, nodeId: string) {
  writes.enqueue(
    `node:put:${nodeId}`,
    async () => {
      const node = nodeCache.get(chatId)?.get(nodeId)
      if (node) await getStore().putNode(node)
    },
    chatId,
  )
}

/**
 * Synchronous on purpose: the chat is active the moment this returns, so a caller that moves
 * state keyed by chat id (generation's running slot) can do it in the same tick.
 */
function createChat(model: string, title = 'New chat'): Chat {
  const now = new Date()
  const chat: Chat = {
    id: uuid(),
    title,
    model,
    createdAt: now,
    updatedAt: now,
    activeLeafId: null,
  }
  if (draftSettings.value) chat.settings = plain(draftSettings.value)
  draftSettings.value = undefined
  nodeCache.set(chat.id, new Map())
  chats.value.push(chat)
  activeChatId.value = chat.id
  writes.enqueue(
    `chat:put:${chat.id}`,
    async () => {
      const current = getChat(chat.id)
      if (current) await getStore().putChat(current)
    },
    chat.id,
  )
  return getChat(chat.id)!
}

async function updateChat(chatId: string, changes: Partial<Omit<Chat, 'id'>>) {
  const chat = getChat(chatId)
  if (!chat) return
  Object.assign(chat, changes)
  persistChat(chatId, Object.keys(changes) as (keyof Chat)[])
}

const renameChat = (chatId: string, title: string) =>
  updateChat(chatId, { title: title.trim() || 'Untitled', titleGenerated: true })

async function togglePin(chatId: string) {
  const chat = getChat(chatId)
  if (chat)
    await updateChat(chatId, { pinned: !chat.pinned || undefined, archived: undefined })
}

async function toggleArchive(chatId: string) {
  const chat = getChat(chatId)
  if (!chat) return
  await updateChat(chatId, { archived: !chat.archived || undefined, pinned: undefined })
  if (chat.archived && activeChatId.value === chatId) newChat()
}

// In-memory state goes first: a generation that is finishing checks getChat() before saving,
// so it can't write rows back after the delete.
async function deleteChat(chatId: string) {
  for (const hook of deleteHooks) hook(chatId)
  chats.value = chats.value.filter((c) => c.id !== chatId)
  nodeCache.delete(chatId)
  dirty.delete(chatId)
  if (activeChatId.value === chatId) newChat()
  writes.dropWhere((op) => op.group === chatId)
  writes.enqueue(`chat:del:${chatId}`, () => getStore().deleteChat(chatId))
}

async function deleteAllChats() {
  for (const hook of deleteHooks) hook(null)
  chats.value = []
  nodeCache.clear()
  dirty.clear()
  newChat()
  writes.dropWhere((op) => op.key.startsWith('chat:') || op.key.startsWith('node:'))
  writes.enqueue('chat:del-all', () => getStore().deleteAllChats())
}

async function setModel(model: string) {
  currentModel.value = model
  if (activeChat.value) await updateChat(activeChat.value.id, { model })
}

async function setChatSettings(chatId: string, settings: GenerationSettings | undefined) {
  await updateChat(chatId, { settings })
}

async function setLeaf(chatId: string, leafId: string | null) {
  await updateChat(chatId, { activeLeafId: leafId })
}

/** Adds a node to cache and queues its save; returns the reactive cached copy. */
async function addNode(node: MessageNode): Promise<MessageNode> {
  const nodes = await ensureNodes(node.chatId)
  nodes.set(node.id, node)
  persistNode(node.chatId, node.id)
  return nodes.get(node.id)!
}

/** Queues a save of the node's current state; repeated calls while one waits collapse into one. */
async function saveNode(node: MessageNode) {
  persistNode(node.chatId, node.id)
}

/** Deletes a node and its descendants, moving the leaf to a surviving branch. */
async function deleteBranch(chatId: string, nodeId: string) {
  const index = chatIndex(chatId)
  const node = index.byId.get(nodeId)
  if (!node) return
  const ids = subtreeIds(index, nodeId)
  const gone = new Set(ids.map((id) => `node:put:${id}`))
  writes.dropWhere((op) => gone.has(op.key))
  // The server deletes everything below the node too
  writes.enqueue(`node:del:${nodeId}`, () => getStore().deleteNode(nodeId), chatId)
  const nodes = nodeCache.get(chatId)
  for (const id of ids) nodes?.delete(id)
  await setLeaf(chatId, newestLeaf(chatIndex(chatId), node.parentId))
}

/** Settings for the active chat, or the draft's pending settings. */
async function setActiveSettings(settings: GenerationSettings | undefined) {
  if (activeChat.value) await setChatSettings(activeChat.value.id, settings)
  else draftSettings.value = settings
}

/** Copies the path up to `nodeId` into a new chat (ChatGPT's "Branch in new chat"). */
async function branchToNewChat(chatId: string, nodeId: string) {
  const source = getChat(chatId)
  if (!source) return
  const path = activePath(chatIndex(chatId), nodeId)
  const pending = draftSettings.value
  draftSettings.value = undefined
  const chat = createChat(source.model, `${source.title} (branch)`)
  draftSettings.value = pending
  let parentId: string | null = null
  const nodes = path.map((n) => {
    const copy: MessageNode = {
      ...plain(n),
      id: uuid(),
      chatId: chat.id,
      parentId,
    }
    parentId = copy.id
    return copy
  })
  nodeCache.set(chat.id, new Map(nodes.map((n) => [n.id, n])))
  const ids = nodes.map((n) => n.id)
  writes.enqueue(
    `node:bulk:${chat.id}`,
    async () => {
      const cache = nodeCache.get(chat.id)
      const live = ids.map((id) => cache?.get(id)).filter((n): n is MessageNode => !!n)
      if (live.length) await getStore().putNodes(live)
    },
    chat.id,
  )
  await updateChat(chat.id, {
    activeLeafId: parentId,
    settings: source.settings ? plain(source.settings) : undefined,
    titleGenerated: true,
    updatedAt: new Date(),
  })
  await openChat(chat.id)
}

/** Full-text search across message text, done by the database. */
async function searchMessages(query: string, limit = 30): Promise<SearchHit[]> {
  const q = query.trim()
  if (q.length < 2) return []
  try {
    // Make sure a message sent a moment ago is searchable
    await writes.flush(1000)
    return await getStore().search(q, limit)
  } catch {
    return []
  }
}

/** Opens a chat with the branch containing `nodeId` visible. */
async function revealNode(chatId: string, nodeId: string) {
  await openChat(chatId)
  await setLeaf(chatId, newestLeaf(chatIndex(chatId), nodeId))
}

export function useChats() {
  return {
    chats,
    loaded,
    loadError,
    activeChatId,
    activeChat,
    activeIndex,
    activeThread,
    activeModel,
    draftSettings,
    setActiveSettings,
    init,
    reset,
    onBeforeDelete,
    activePath: chatPath,
    ensureNodes,
    getChat,
    getNode,
    chatIndex,
    openChat,
    newChat,
    createChat,
    updateChat,
    renameChat,
    togglePin,
    toggleArchive,
    deleteChat,
    deleteAllChats,
    setModel,
    setChatSettings,
    setLeaf,
    addNode,
    saveNode,
    deleteBranch,
    branchToNewChat,
    searchMessages,
    revealNode,
  }
}
