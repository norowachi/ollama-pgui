<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useAccount } from '../../composables/useAccount'
import { errorMessage } from '../../composables/useToasts'
import OllamaAvatar from '../ui/OllamaAvatar.vue'

/** Shown over the running app after the session ended, rather than on a cold start. */
defineProps<{ expired?: boolean }>()

const account = useAccount()
const mode = ref<'login' | 'register'>('login')
const username = ref('')
const password = ref('')
const error = ref('')
const busy = ref(false)
const usernameInput = ref<HTMLInputElement>()

const registering = computed(() => mode.value === 'register')

async function setMode(next: 'login' | 'register') {
  mode.value = next
  error.value = ''
  await nextTick()
  usernameInput.value?.focus()
}

async function submit() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const action = registering.value ? account.register : account.login
    await action(username.value.trim(), password.value)
    password.value = ''
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  await nextTick()
  usernameInput.value?.focus()
})
</script>

<template>
  <div class="bg-page text-text flex h-dvh w-full items-center justify-center p-4">
    <form
      class="bg-panel border-border-strong w-full max-w-[380px] rounded-xl border shadow-2xl"
      data-testid="auth-screen"
      @submit.prevent="submit"
    >
      <header class="border-border flex items-center gap-2 border-b px-4 py-3">
        <OllamaAvatar :size="24" />
        <h1 class="text-[14px] font-semibold">Ollama GUI</h1>
      </header>

      <div class="space-y-3 p-4">
        <p class="text-text-secondary text-[12.5px] leading-relaxed">
          {{
            registering
              ? 'Create an account to keep your chats on this server.'
              : 'Sign in to open your chats.'
          }}
        </p>

        <div class="space-y-1">
          <label for="auth-username" class="text-text block text-[12.5px]">
            Username
          </label>
          <input
            id="auth-username"
            ref="usernameInput"
            v-model="username"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            required
            class="border-border bg-list text-text focus:border-accent w-full rounded-lg border px-3 py-1.5 text-[12.5px] outline-none"
            data-testid="auth-username"
          />
          <p v-if="registering" class="text-text-muted text-[11.5px]">
            3–32 characters: letters, digits, “.” “_” or “-”
          </p>
        </div>

        <div class="space-y-1">
          <label for="auth-password" class="text-text block text-[12.5px]">
            Password
          </label>
          <input
            id="auth-password"
            v-model="password"
            type="password"
            :autocomplete="registering ? 'new-password' : 'current-password'"
            required
            class="border-border bg-list text-text focus:border-accent w-full rounded-lg border px-3 py-1.5 text-[12.5px] outline-none"
            data-testid="auth-password"
          />
          <p v-if="registering" class="text-text-muted text-[11.5px]">
            At least 8 characters
          </p>
        </div>

        <p
          v-if="error"
          class="text-red text-[12px]"
          role="alert"
          data-testid="auth-error"
        >
          {{ error }}
        </p>
        <p v-else-if="expired" class="text-text-muted text-[12px]">
          Your session ended. Sign in again to keep working; unsaved changes are kept.
        </p>

        <button
          type="submit"
          :disabled="busy || !username.trim() || !password"
          class="bg-accent w-full rounded-lg px-3 py-1.5 text-[12.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
          data-testid="auth-submit"
        >
          {{ busy ? 'Please wait…' : registering ? 'Create account' : 'Sign in' }}
        </button>

        <p
          v-if="account.allowRegistration.value || registering"
          class="text-text-secondary pt-1 text-center text-[12px]"
        >
          <template v-if="registering">
            Already have an account?
            <button
              type="button"
              class="text-accent hover:underline"
              data-testid="auth-switch"
              @click="setMode('login')"
            >
              Sign in
            </button>
          </template>
          <template v-else>
            No account yet?
            <button
              type="button"
              class="text-accent hover:underline"
              data-testid="auth-switch"
              @click="setMode('register')"
            >
              Create one
            </button>
          </template>
        </p>
        <p v-else class="text-text-muted pt-1 text-center text-[11.5px]">
          New accounts are created by the server's administrator.
        </p>
      </div>
    </form>
  </div>
</template>
