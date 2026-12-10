import { reactive } from 'vue'

export interface WriteQueueOptions {
  /** Waits between retries while the server is unreachable; the last one repeats. */
  retryDelaysMs?: number[]
  isTransient(error: unknown): boolean
  isUnauthorized(error: unknown): boolean
  /** A write the server will never accept (validation error, chat already gone). */
  onDropped?(key: string, error: unknown): void
}

interface Op {
  key: string
  group?: string
  run(): Promise<void>
}

export type QueueStatus = 'idle' | 'saving' | 'offline' | 'paused'

/**
 * Write-behind queue for everything the app saves.
 *
 * The UI updates in memory first and queues the save. Writes go out strictly one at a time, in
 * the order they were first queued, which keeps two guarantees that plain fire-and-forget
 * requests would not:
 *   - a message's final save can never be overtaken by an older partial save of the same message
 *   - a chat exists on the server before its messages are written
 * Queueing a key that is already waiting replaces that write but keeps its place in line, so a
 * streaming reply costs one request per interval rather than a growing backlog. `run` reads the
 * current state when it executes, so a retry always sends the latest data.
 *
 * While the server is unreachable, writes stay queued and are retried with backoff.
 */
export function createWriteQueue(options: WriteQueueOptions) {
  const delays = options.retryDelaysMs ?? [1000, 2000, 5000, 10_000, 20_000]
  const state = reactive({ status: 'idle' as QueueStatus, pending: 0, error: '' })

  let ops = new Map<string, Op>()
  let inFlight: Op | null = null
  let running = false
  let paused = false
  let failures = 0
  /** Bumped by clear(), so a write that was on the wire at the time can't be re-queued afterwards. */
  let epoch = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let idleWaiters: (() => void)[] = []

  function refresh() {
    state.pending = ops.size + (inFlight ? 1 : 0)
    if (paused) state.status = 'paused'
    else if (timer) state.status = 'offline'
    else state.status = running ? 'saving' : 'idle'
    if (!running && !ops.size && !inFlight) {
      for (const resolve of idleWaiters.splice(0)) resolve()
    }
  }

  /** Puts a failed write back at the head, unless a newer write for the same key superseded it. */
  function requeueFront(op: Op) {
    if (ops.has(op.key)) return
    ops = new Map([[op.key, op], ...ops])
  }

  async function pump() {
    if (running || paused || timer) return
    running = true
    refresh()
    try {
      while (!paused) {
        const next = ops.values().next()
        if (next.done) break
        const op = next.value
        ops.delete(op.key)
        inFlight = op
        const startedIn = epoch
        refresh()
        try {
          await op.run()
          if (startedIn === epoch) {
            failures = 0
            state.error = ''
          }
        } catch (error) {
          if (startedIn !== epoch) {
            // Cleared while this was on the wire (sign-out, a different user): it belongs to
            // someone else now, so neither retry nor report it
          } else if (options.isUnauthorized(error)) {
            requeueFront(op)
            paused = true
          } else if (options.isTransient(error)) {
            requeueFront(op)
            state.error = error instanceof Error ? error.message : String(error)
            const delay = delays[Math.min(failures, delays.length - 1)]!
            failures++
            timer = setTimeout(() => {
              timer = undefined
              void pump()
            }, delay)
            break
          } else {
            options.onDropped?.(op.key, error)
          }
        } finally {
          inFlight = null
        }
      }
    } finally {
      running = false
      refresh()
    }
  }

  return {
    state,

    /** Queues a write. `group` (usually a chat id) lets a delete discard that chat's pending writes. */
    enqueue(key: string, run: () => Promise<void>, group?: string) {
      ops.set(key, { key, group, run })
      refresh()
      void pump()
    },

    /** Discards waiting writes that match. A write already on the wire still completes. */
    dropWhere(predicate: (op: { key: string; group?: string }) => boolean) {
      for (const [key, op] of ops) if (predicate(op)) ops.delete(key)
      refresh()
    },

    /** Resolves once everything queued has been written, or after `timeoutMs`. */
    flush(timeoutMs = 5000): Promise<void> {
      if (!running && !ops.size && !inFlight) return Promise.resolve()
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(t)
          resolve()
        }
        const t = setTimeout(() => {
          idleWaiters = idleWaiters.filter((w) => w !== done)
          resolve()
        }, timeoutMs)
        idleWaiters.push(done)
      })
    },

    /** Try again now instead of waiting for the next backoff. */
    retryNow() {
      if (timer) clearTimeout(timer)
      timer = undefined
      failures = 0
      void pump()
    },

    /** After signing back in as the same user: carry on with what was waiting. */
    resume() {
      paused = false
      void pump()
    },

    /** Forgets everything waiting, e.g. when a different user signs in. */
    clear() {
      epoch++
      ops = new Map()
      paused = false
      failures = 0
      if (timer) clearTimeout(timer)
      timer = undefined
      state.error = ''
      refresh()
    },
  }
}

export type WriteQueue = ReturnType<typeof createWriteQueue>
