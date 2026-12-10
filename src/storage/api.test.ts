import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiHooks, isTransient, request } from './api'

afterEach(() => {
  vi.unstubAllGlobals()
  apiHooks.onUnauthorized = undefined
})

const respond = (status: number, body: unknown = {}) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(status === 204 ? null : JSON.stringify(body), { status }),
    ),
  )

describe('which failures are retried', () => {
  it.each([
    [0, true], // server unreachable
    [408, true],
    [429, true],
    [502, true],
    [503, true],
    [504, true],
    [500, false], // a bug: retrying would block every save behind it forever
    [400, false],
    [401, false],
    [404, false],
    [409, false],
  ])('status %i → retried: %s', (status, retried) => {
    expect(isTransient(new ApiError(status, 'x'))).toBe(retried)
  })

  it('does not retry things that are not API errors', () => {
    expect(isTransient(new Error('x'))).toBe(false)
  })
})

describe('request', () => {
  it('turns a network failure into status 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    )
    await expect(request('GET', '/chats')).rejects.toMatchObject({ status: 0 })
  })

  it('uses the servers message, and a generic one for non-JSON gateway pages', async () => {
    respond(409, { error: 'Chat id is already in use' })
    await expect(request('PUT', '/chats/x', {})).rejects.toThrow(
      'Chat id is already in use',
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Bad gateway</html>', { status: 502 })),
    )
    await expect(request('GET', '/chats')).rejects.toThrow('Server error (502)')
  })

  it('reports an ended session on data requests, but not a wrong password on the sign-in form', async () => {
    const onUnauthorized = vi.fn()
    apiHooks.onUnauthorized = onUnauthorized
    respond(401, { error: 'Sign in required' })
    await expect(request('GET', '/chats')).rejects.toMatchObject({ status: 401 })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    await expect(request('POST', '/auth/login', {})).rejects.toMatchObject({
      status: 401,
    })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('sends small bodies with keepalive (so an in-flight save survives a reload) and large ones without', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await request('PUT', '/nodes/1', { text: 'small' })
    await request('PUT', '/nodes/2', { text: 'x'.repeat(40_000) })
    await request('GET', '/chats')
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][]
    expect(calls.map(([, init]) => init.keepalive)).toEqual([true, false, false])
  })
})
