<script setup lang="ts">
import { IconPlugConnectedX } from '@tabler/icons-vue'
import { ref } from 'vue'
import { useAccount } from '../../composables/useAccount'

defineEmits<{ retry: [] }>()
const account = useAccount()
const retrying = ref(false)

async function retry() {
  retrying.value = true
  try {
    await account.refresh()
  } finally {
    retrying.value = false
  }
}
</script>

<template>
  <div class="bg-page text-text flex h-dvh w-full items-center justify-center p-4">
    <div
      class="border-red/30 bg-red/5 w-full max-w-[440px] rounded-xl border p-4"
      role="alert"
      data-testid="server-offline"
    >
      <div class="flex items-start gap-2.5">
        <IconPlugConnectedX :size="18" class="text-red mt-0.5 flex-none" />
        <div class="min-w-0 flex-1 space-y-2">
          <p class="text-text text-[13px] font-semibold">Can't reach the chat server</p>
          <p class="text-text-secondary text-[12.5px] leading-relaxed">
            {{ account.offlineReason.value }}. Chats are stored in PostgreSQL by the
            Ollama GUI server, so it has to be running and reachable from this address.
          </p>
          <button
            type="button"
            class="border-border hover:bg-hover rounded-md border px-2.5 py-1 text-[12px]"
            :disabled="retrying"
            data-testid="server-retry"
            @click="retry"
          >
            {{ retrying ? 'Trying…' : 'Retry' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
