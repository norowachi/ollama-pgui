<script setup lang="ts">
import { useEventListener, useIntervalFn } from '@vueuse/core'
import { computed, nextTick, ref, watch } from 'vue'
import AuthScreen from './components/account/AuthScreen.vue'
import ServerOffline from './components/account/ServerOffline.vue'
import ChatHeader from './components/chat/ChatHeader.vue'
import ChatSettingsPanel from './components/chat/ChatSettingsPanel.vue'
import Thread from './components/chat/Thread.vue'
import CommandPalette from './components/CommandPalette.vue'
import Composer from './components/composer/Composer.vue'
import ConnectionBanner from './components/ConnectionBanner.vue'
import ModelManager from './components/models/ModelManager.vue'
import Settings from './components/settings/Settings.vue'
import Sidebar from './components/sidebar/Sidebar.vue'
import ConfirmDialog from './components/ui/ConfirmDialog.vue'
import ToastHost from './components/ui/ToastHost.vue'
import { useAccount } from './composables/useAccount'
import { useChats } from './composables/useChats'
import { confirmAction } from './composables/useConfirm'
import { useGeneration } from './composables/useGeneration'
import { detectLegacy, legacyDismissed } from './composables/useLegacyImport'
import { useModels } from './composables/useModels'
import { usePresets } from './composables/usePresets'
import { applyTheme, currentModel } from './composables/useSettings'
import { errorMessage } from './composables/useToasts'
import { chatSettingsOpen, closeModal, modal, toggleModal } from './composables/useUi'

const account = useAccount()
const chats = useChats()
const generation = useGeneration()
const models = useModels()
const presets = usePresets()
const composer = ref<InstanceType<typeof Composer>>()

applyTheme()

async function connect() {
  await models.refresh()
  const names = models.models.value.map((m) => m.name)
  if (names.length && !names.includes(currentModel.value)) currentModel.value = names[0]
}

/** Signed out (e.g. the session expired) while the app is already on screen. */
const signedOutMidUse = computed(
  () => account.state.value === 'signin' && chats.loaded.value,
)

// A native <dialog> sits above everything, including the sign-in overlay: close them first
watch(signedOutMidUse, (out) => {
  if (out) {
    closeModal()
    chatSettingsOpen.value = false
  }
})

/** Loads chats and presets once we know who is using the app. */
async function load() {
  // The model list doesn't depend on the chats, so fetch both at once
  const connecting = connect()
  try {
    await Promise.all([chats.init(), presets.loadPresets()])
  } catch (error) {
    // Without chats the app can't work; show the retry screen rather than an unusable composer
    account.fail(errorMessage(error))
    return
  }
  if (!legacyDismissed()) void detectLegacy()
  await connecting
  await composer.value?.focus()
}

// Whenever the app becomes usable (first load, or after signing in) load that user's data
watch(
  () => account.state.value,
  (state, previous) => {
    if (state === 'ready' && !chats.loaded.value) void load()
    // Signed back in after the session ended: the chats on screen are already this user's
    else if (state === 'ready' && previous === 'signin') void models.refresh()
  },
)
void account.refresh()

// Return focus to the composer when a dialog closes, rather than to the button that opened it
watch(modal, async (value, previous) => {
  if (value || !previous) return
  await nextTick()
  composer.value?.focus()
})

// Keep retrying quietly while Ollama is unreachable, and re-check when the tab regains focus.
useIntervalFn(() => {
  if (models.connection.value === 'error') void connect()
}, 10_000)
useEventListener(window, 'focus', () => void models.refresh())

useEventListener(window, 'keydown', async (event: KeyboardEvent) => {
  // Esc stops the active chat's reply from anywhere, unless something else already handled it
  // (closing a dialog or menu, cancelling an inline edit)
  const menuOpen = !!document.querySelector('[role="menu"]')
  if (
    event.key === 'Escape' &&
    !event.defaultPrevented &&
    !modal.value &&
    !menuOpen &&
    generation.isGenerating(chats.activeChat.value?.id)
  ) {
    generation.stop(chats.activeChat.value?.id)
    return
  }
  const mod = event.metaKey || event.ctrlKey
  if (!mod) return
  const key = event.key.toLowerCase()
  if (key === 'k' && !event.shiftKey) {
    event.preventDefault()
    toggleModal('palette')
  } else if (key === 'o' && event.shiftKey) {
    event.preventDefault()
    modal.value = null
    chats.newChat()
  } else if (
    key === 'backspace' &&
    event.shiftKey &&
    chats.activeChat.value &&
    !modal.value
  ) {
    event.preventDefault()
    const chat = chats.activeChat.value
    const ok = await confirmAction({
      title: 'Delete chat?',
      message: `"${chat.title}" will be deleted.`,
      confirmLabel: 'Delete',
      danger: true,
    })
    if (ok) await chats.deleteChat(chat.id)
  }
})
</script>

<template>
  <div
    v-if="account.state.value === 'loading'"
    class="bg-page h-dvh w-full"
    aria-busy="true"
  />
  <ServerOffline v-else-if="account.state.value === 'offline'" />
  <AuthScreen v-else-if="account.state.value === 'signin' && !chats.loaded.value" />
  <div
    v-else
    class="bg-page text-text flex h-dvh w-full overflow-hidden"
    :inert="signedOutMidUse || undefined"
  >
    <Sidebar />
    <main class="flex min-w-0 flex-1 flex-col">
      <ChatHeader />
      <ConnectionBanner />
      <Thread />
      <Composer ref="composer" />
    </main>
    <ChatSettingsPanel />
    <Settings />
    <ModelManager />
    <CommandPalette />
    <ConfirmDialog />
    <ToastHost />
  </div>
  <!-- The session ended mid-use: sign in over the app so nothing on screen is lost -->
  <div v-if="signedOutMidUse" class="fixed inset-0 z-[70] backdrop-blur-sm">
    <AuthScreen expired />
  </div>
</template>
