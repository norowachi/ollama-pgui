import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWriteQueue } from './queue'

class Transient extends Error {}
class Denied extends Error {}
class Rejected extends Error {}

function make(overrides: Partial<Parameters<typeof createWriteQueue>[0]> = {}) {
  const dropped: string[] = []
  const queue = createWriteQueue({
    retryDelaysMs: [100, 200],
    isTransient: (e) => e instanceof Transient,
    isUnauthorized: (e) => e instanceof Denied,
    onDropped: (key) => dropped.push(key),
    ...overrides,
  })
  return { queue, dropped }
}

const deferred = () => {
  let resolve!: () => void
  let reject!: (e: unknown) => void
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('ordering', () => {
  it('runs writes one at a time, in the order they were queued', async () => {
    const { queue } = make()
    const log: string[] = []
    const gate = deferred()
    queue.enqueue('a', async () => {
      log.push('a:start')
      await gate.promise
      log.push('a:end')
    })
    queue.enqueue('b', async () => void log.push('b'))
    queue.enqueue('c', async () => void log.push('c'))
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual(['a:start'])
    gate.resolve()
    await queue.flush()
    expect(log).toEqual(['a:start', 'a:end', 'b', 'c'])
  })

  it('replacing a waiting write keeps its place in line', async () => {
    const { queue } = make()
    const log: string[] = []
    const gate = deferred()
    queue.enqueue('first', () => gate.promise)
    queue.enqueue('node', async () => void log.push('node v1'))
    queue.enqueue('other', async () => void log.push('other'))
    queue.enqueue('node', async () => void log.push('node v2'))
    gate.resolve()
    await queue.flush()
    expect(log).toEqual(['node v2', 'other'])
  })

  it('a write queued while the same key is on the wire runs after it (the final save wins)', async () => {
    const { queue } = make()
    const log: string[] = []
    const gate = deferred()
    queue.enqueue('node', async () => {
      log.push('partial:start')
      await gate.promise
      log.push('partial:end')
    })
    await vi.advanceTimersByTimeAsync(0)
    queue.enqueue('node', async () => void log.push('final'))
    gate.resolve()
    await queue.flush()
    expect(log).toEqual(['partial:start', 'partial:end', 'final'])
  })

  it('coalesces a burst of saves into the latest one', async () => {
    const { queue } = make()
    let sent = 0
    let text = ''
    const save = async () => void sent++
    const gate = deferred()
    queue.enqueue('block', () => gate.promise)
    for (const t of ['a', 'ab', 'abc']) {
      text = t
      queue.enqueue('node', save)
    }
    gate.resolve()
    await queue.flush()
    expect(sent).toBe(1)
    expect(text).toBe('abc')
  })
})

describe('failures', () => {
  it('retries with backoff while the server is down, then catches up in order', async () => {
    const { queue } = make()
    const log: string[] = []
    let up = false
    queue.enqueue('chat', async () => {
      if (!up) throw new Transient('down')
      log.push('chat')
    })
    queue.enqueue('node', async () => void log.push('node'))
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.state.status).toBe('offline')
    expect(queue.state.error).toBe('down')
    expect(queue.state.pending).toBe(2)
    expect(log).toEqual([])

    await vi.advanceTimersByTimeAsync(100) // retry 1 fails
    expect(queue.state.status).toBe('offline')
    up = true
    await vi.advanceTimersByTimeAsync(200) // retry 2 succeeds
    expect(log).toEqual(['chat', 'node'])
    expect(queue.state).toMatchObject({ status: 'idle', pending: 0, error: '' })
  })

  it('retryNow skips the wait', async () => {
    const { queue } = make()
    let up = false
    let done = false
    queue.enqueue('x', async () => {
      if (!up) throw new Transient('down')
      done = true
    })
    await vi.advanceTimersByTimeAsync(0)
    up = true
    queue.retryNow()
    await queue.flush()
    expect(done).toBe(true)
  })

  it('a retry sends the latest state, not what was queued', async () => {
    const { queue } = make()
    let value = 'old'
    const seen: string[] = []
    let up = false
    queue.enqueue('x', async () => {
      if (!up) throw new Transient('down')
      seen.push(value)
    })
    await vi.advanceTimersByTimeAsync(0)
    value = 'new'
    up = true
    await vi.advanceTimersByTimeAsync(100)
    expect(seen).toEqual(['new'])
  })

  it('drops a write the server rejects for good and carries on', async () => {
    const { queue, dropped } = make()
    const log: string[] = []
    queue.enqueue('bad', async () => {
      throw new Rejected('400')
    })
    queue.enqueue('good', async () => void log.push('good'))
    await queue.flush()
    expect(dropped).toEqual(['bad'])
    expect(log).toEqual(['good'])
    expect(queue.state.status).toBe('idle')
  })

  it('a newer write for the same key replaces a failed one instead of duplicating it', async () => {
    const { queue } = make()
    const log: string[] = []
    let first = true
    queue.enqueue('node', async () => {
      if (first) {
        first = false
        throw new Transient('blip')
      }
      log.push('v1')
    })
    await vi.advanceTimersByTimeAsync(0)
    queue.enqueue('node', async () => void log.push('v2'))
    await vi.advanceTimersByTimeAsync(100)
    expect(log).toEqual(['v2'])
  })
})

describe('signing out and in', () => {
  it('pauses on 401 and keeps the writes until resumed', async () => {
    const { queue, dropped } = make()
    const log: string[] = []
    let signedIn = false
    queue.enqueue('a', async () => {
      if (!signedIn) throw new Denied('401')
      log.push('a')
    })
    queue.enqueue('b', async () => void log.push('b'))
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.state).toMatchObject({ status: 'paused', pending: 2 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(log).toEqual([])
    signedIn = true
    queue.resume()
    await queue.flush()
    expect(log).toEqual(['a', 'b'])
    expect(dropped).toEqual([])
  })

  it('clear forgets queued writes (a different user signed in)', async () => {
    const { queue } = make()
    const log: string[] = []
    queue.enqueue('a', async () => {
      throw new Denied('401')
    })
    queue.enqueue('b', async () => void log.push('b'))
    await vi.advanceTimersByTimeAsync(0)
    queue.clear()
    queue.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual([])
    expect(queue.state).toMatchObject({ status: 'idle', pending: 0 })
  })
})

describe('clear while a write is on the wire', () => {
  it('does not re-queue it for whoever signs in next', async () => {
    const { queue, dropped } = make()
    const log: string[] = []
    const gate = deferred()
    queue.enqueue('old-user-write', async () => {
      log.push('old:start')
      await gate.promise // still in flight when the user signs out
      throw new Denied('401') // the session ended meanwhile
    })
    await vi.advanceTimersByTimeAsync(0)
    queue.clear()
    gate.resolve()
    await vi.advanceTimersByTimeAsync(0)
    queue.resume() // the next user signs in
    queue.enqueue('new-user-write', async () => void log.push('new'))
    await queue.flush()
    expect(log).toEqual(['old:start', 'new'])
    expect(dropped).toEqual([])
    expect(queue.state).toMatchObject({ status: 'idle', pending: 0 })
  })

  it('does not retry an old write that failed transiently after clear', async () => {
    const { queue } = make()
    const gate = deferred()
    let attempts = 0
    queue.enqueue('x', async () => {
      attempts++
      await gate.promise
      throw new Transient('down')
    })
    await vi.advanceTimersByTimeAsync(0)
    queue.clear()
    gate.resolve()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(attempts).toBe(1)
  })
})

describe('dropWhere / flush', () => {
  it('discards matching waiting writes only', async () => {
    const { queue } = make()
    const log: string[] = []
    const gate = deferred()
    queue.enqueue('block', () => gate.promise)
    queue.enqueue('n1', async () => void log.push('n1'), 'chat-1')
    queue.enqueue('n2', async () => void log.push('n2'), 'chat-2')
    queue.dropWhere((op) => op.group === 'chat-1')
    gate.resolve()
    await queue.flush()
    expect(log).toEqual(['n2'])
  })

  it('flush gives up after the timeout when the server stays down', async () => {
    const { queue } = make()
    queue.enqueue('x', async () => {
      throw new Transient('down')
    })
    const flushed = vi.fn()
    void queue.flush(1000).then(flushed)
    await vi.advanceTimersByTimeAsync(999)
    expect(flushed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(flushed).toHaveBeenCalled()
  })
})
