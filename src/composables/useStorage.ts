import { watchEffect } from 'vue'
import { isTransient, isUnauthorized, ApiError } from '../storage/api'
import { createWriteQueue } from '../storage/queue'
import { errorMessage, toast } from './useToasts'

/**
 * Everything the app saves goes through this queue (see storage/queue.ts). The UI never waits
 * on the server for an edit; if the server is unreachable the writes stay here and retry.
 */
export const writes = createWriteQueue({
  isTransient,
  isUnauthorized,
  onDropped(_key, error) {
    // The chat or message was deleted before its save arrived: nothing worth reporting
    if (error instanceof ApiError && error.status === 404) return
    toast(`Could not save to the server: ${errorMessage(error)}`, 'error')
  },
})

export function useStorage() {
  return { state: writes.state, retryNow: writes.retryNow }
}

if (typeof window !== 'undefined') {
  // Closing or reloading with saves still queued would lose them: let the browser ask first.
  window.addEventListener('beforeunload', (event) => {
    if (writes.state.pending > 0) {
      event.preventDefault()
      event.returnValue = ''
    }
  })
  // Exposed for tests and debugging: idle | saving | offline | paused
  watchEffect(() => {
    document.documentElement.dataset.sync = writes.state.status
  })
}
