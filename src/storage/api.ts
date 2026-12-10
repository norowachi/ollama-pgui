/** Same-origin JSON client for the API server. In dev Vite proxies this prefix; in Docker nginx does. */
export const API_BASE = '/_api'

export class ApiError extends Error {
  /** HTTP status, or 0 when the server could not be reached at all. */
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export const apiHooks: {
  /** Called when a data request is refused because the session ended. */
  onUnauthorized?: () => void
} = {}

export async function request<T = void>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  let response: Response
  try {
    response = await fetch(API_BASE + path, {
      method,
      headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: payload,
      credentials: 'same-origin',
      // Lets a save that is already on the wire finish if the tab is closed or reloaded.
      // Browsers cap keepalive bodies at 64 KB in total, so only small requests use it.
      keepalive: payload !== undefined && payload.length < 30_000,
    })
  } catch {
    throw new ApiError(0, 'Could not reach the chat server')
  }
  if (!response.ok) {
    let message = `Server error (${response.status})`
    try {
      const data = (await response.json()) as { error?: string }
      if (data.error) message = data.error
    } catch {
      // not JSON, e.g. a gateway error page
    }
    // A wrong password on the sign-in form is a 401 too, but not an expired session
    if (response.status === 401 && !path.startsWith('/auth/')) apiHooks.onUnauthorized?.()
    throw new ApiError(response.status, message)
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

/**
 * Worth retrying: the server couldn't be reached, or says it is busy or briefly unavailable.
 * A plain 500 is not: it means this request hit a bug, and sending it again would fail the same
 * way forever while every save queued behind it waited.
 */
const TRANSIENT_STATUSES = new Set([0, 408, 429, 502, 503, 504])

export function isTransient(error: unknown) {
  return error instanceof ApiError && TRANSIENT_STATUSES.has(error.status)
}

export const isUnauthorized = (error: unknown) =>
  error instanceof ApiError && error.status === 401
