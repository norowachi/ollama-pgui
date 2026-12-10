import { useLocalStorage } from '@vueuse/core'
import { computed, ref } from 'vue'
import { ApiError, apiHooks, request } from '../storage/api'
import { useChats } from './useChats'
import { usePresets } from './usePresets'
import { writes } from './useStorage'
import { errorMessage } from './useToasts'

export interface AccountUser {
  id: string
  username: string
}

interface Me {
  authEnabled: boolean
  allowRegistration: boolean
  user: AccountUser | null
}

/**
 * loading   asking the server who we are
 * signin    accounts are on and nobody is signed in (or the session ended)
 * ready     the app can load chats (signed in, or accounts are off)
 * offline   the server could not be reached
 */
export type AccountState = 'loading' | 'signin' | 'ready' | 'offline'

const state = ref<AccountState>('loading')
const authEnabled = ref(false)
const allowRegistration = ref(false)
const user = ref<AccountUser | null>(null)
const offlineReason = ref('')
/** Who the in-memory chats belong to, so a different user never sees (or saves) someone else's. */
const lastUserId = useLocalStorage('ollama-gui:user-id', '')

const signedIn = computed(() => authEnabled.value && !!user.value)

// A request came back 401: the session ended (expired, signed out elsewhere, password changed)
apiHooks.onUnauthorized = () => {
  if (authEnabled.value && state.value === 'ready') {
    user.value = null
    state.value = 'signin'
  }
}

async function refresh() {
  try {
    const me = await request<Me>('GET', '/auth/me')
    authEnabled.value = me.authEnabled
    allowRegistration.value = me.allowRegistration
    user.value = me.user
    offlineReason.value = ''
    state.value = me.authEnabled && !me.user ? 'signin' : 'ready'
    if (state.value === 'ready') adoptUser()
  } catch (error) {
    offlineReason.value = errorMessage(error)
    state.value = 'offline'
  }
}

/** Keeps queued saves for the same user; drops them and the cached chats for a different one. */
function adoptUser() {
  const id = user.value?.id ?? ''
  if (lastUserId.value && id !== lastUserId.value) {
    writes.clear()
    useChats().reset()
    usePresets().resetPresets()
  } else {
    writes.resume()
  }
  lastUserId.value = id
}

/** The app couldn't load its data from the server: show the retry screen. */
function fail(reason: string) {
  offlineReason.value = reason
  state.value = 'offline'
}

async function signIn(mode: 'login' | 'register', username: string, password: string) {
  const { user: next } = await request<{ user: AccountUser }>('POST', `/auth/${mode}`, {
    username,
    password,
  })
  user.value = next
  state.value = 'ready'
  adoptUser()
}

async function signOut() {
  // Let pending saves reach the server while the session is still valid
  await writes.flush(3000)
  try {
    await request('POST', '/auth/logout', {})
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) throw error
  }
  user.value = null
  writes.clear()
  useChats().reset()
  usePresets().resetPresets()
  lastUserId.value = ''
  state.value = 'signin'
}

export function useAccount() {
  return {
    state,
    authEnabled,
    allowRegistration,
    user,
    signedIn,
    offlineReason,
    refresh,
    fail,
    login: (username: string, password: string) => signIn('login', username, password),
    register: (username: string, password: string) =>
      signIn('register', username, password),
    signOut,
  }
}
