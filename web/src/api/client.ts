import { getApiUrl } from '../config'
const BASE_URL = getApiUrl()

/**
 * Fired when a data request is rejected with 401: the session token is gone or
 * expired. The auth provider listens, clears its user, and ProtectedRoute
 * redirects to /login with the current location saved (#284).
 */
export const UNAUTHORIZED_EVENT = 'aether:unauthorized'

export function getToken(): string | null {
  return localStorage.getItem('aether_token')
}

export function setToken(token: string): void {
  localStorage.setItem('aether_token', token)
}

export function clearToken(): void {
  localStorage.removeItem('aether_token')
}

export class ApiError extends Error {
  status: number
  /** Parsed JSON error body, when the server sent one (e.g. 403 service_access_denied). */
  body: unknown
  constructor(status: number, message: string, body?: unknown) {
    super(message)
    this.status = status
    this.body = body
  }
}

export interface RequestOptions {
  binary?: boolean
  signal?: AbortSignal
  /** Ask the server to return 202 immediately and deliver the result over the WebSocket. */
  async?: boolean
  /** Client-generated execution id (UUID; the server generates one when absent or malformed), echoed in the 202 and in `cell_output` events. */
  executionId?: string
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<T> {
  const headers: Record<string, string> = {}

  if (body && !options?.binary) {
    headers['Content-Type'] = 'application/json'
  }

  const token = getToken()
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }

  if (localStorage.getItem('aether_admin_mode') === 'true') {
    headers['X-AETHER-Admin-Mode'] = 'true'
  }

  if (options?.async) {
    headers['Prefer'] = 'respond-async'
  }
  if (options?.executionId) {
    headers['X-Aether-Execution-Id'] = options.executionId
  }

  const res = await fetch(BASE_URL + path, {
    method,
    headers,
    body: body ? (options?.binary ? (body as BodyInit) : JSON.stringify(body)) : undefined,
    signal: options?.signal,
  })

  if (!res.ok) {
    // A 401 on anything but the auth endpoints themselves means the stored
    // session is no longer usable. Drop it and let the app re-route to /login
    // instead of leaving the user on a page whose every action fails.
    if (res.status === 401 && !path.startsWith('/api/v1/auth/')) {
      clearToken()
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
    }
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new ApiError(res.status, err.error || res.statusText, err)
  }

  if (res.status === 204) return undefined as T
  return res.json()
}

export const api = {
  get: <T>(path: string, options?: { signal?: AbortSignal }) => request<T>('GET', path, undefined, options),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) => request<T>('POST', path, body, options),
  put: <T>(path: string, body?: unknown, options?: { signal?: AbortSignal }) => request<T>('PUT', path, body, options),
  patch: <T>(path: string, body?: unknown, options?: { signal?: AbortSignal }) => request<T>('PATCH', path, body, options),
  delete: <T>(path: string, options?: { signal?: AbortSignal }) => request<T>('DELETE', path, undefined, options),
  /** Multipart POST: the same auth/admin headers as every call, raw FormData body. */
  upload: <T>(path: string, body: FormData, options?: { signal?: AbortSignal }) =>
    request<T>('POST', path, body, { binary: true, signal: options?.signal }),
}

export const toolsApi = {
  list: (): Promise<Tool[]> => api.get('/api/v1/tools'),
  get: (id: string): Promise<Tool> => api.get(`/api/v1/tools/${id}`),
  create: (data: Partial<Tool>): Promise<{ id: string }> => api.post('/api/v1/tools', data),
  update: (id: string, data: Partial<Tool>): Promise<void> => api.put(`/api/v1/tools/${id}`, data),
  delete: (id: string): Promise<void> => api.delete(`/api/v1/tools/${id}`),
  test: (id: string): Promise<{ status: number; body?: string; result?: any }> => api.post(`/api/v1/tools/${id}/test`),
}

import type { Tool } from '../types/agent'
