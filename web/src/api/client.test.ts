import { describe, test, expect } from 'vitest'
import { http, HttpResponse } from 'msw'
import { server } from '../test/server'
import { api, ApiError, UNAUTHORIZED_EVENT } from './client'

describe('request error body', () => {
  test('populates ApiError.body with the parsed JSON error payload', async () => {
    const payload = {
      error: 'example_error',
      detail: 'nope',
    }
    server.use(
      http.get('/api/v1/execute-error-probe', () =>
        HttpResponse.json(payload, { status: 409 }),
      ),
    )

    await expect(api.get('/api/v1/execute-error-probe')).rejects.toMatchObject({
      status: 409,
      message: 'example_error',
      body: payload,
    })
  })

  test('keeps the status text message when the body is not JSON', async () => {
    server.use(
      http.get('/api/v1/execute-error-probe-text', () =>
        new HttpResponse('boom', { status: 500 }),
      ),
    )

    try {
      await api.get('/api/v1/execute-error-probe-text')
      throw new Error('expected the request to reject')
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      const apiErr = err as ApiError
      expect(apiErr.status).toBe(500)
      expect(apiErr.body).toMatchObject({ error: expect.any(String) })
    }
  })
})


describe('session expiry', () => {
  test('a 401 on a data request clears the token and signals re-authentication', async () => {
    localStorage.setItem('aether_token', 'stale-token')
    const signal = new Promise<Event>((resolve) => {
      window.addEventListener(UNAUTHORIZED_EVENT, resolve, { once: true })
    })
    server.use(
      http.get('/api/v1/notebooks/expired-probe', () =>
        HttpResponse.json({ error: 'invalid token' }, { status: 401 }),
      ),
    )

    await expect(api.get('/api/v1/notebooks/expired-probe')).rejects.toMatchObject({ status: 401 })

    expect(await signal).toBeTruthy()
    expect(localStorage.getItem('aether_token')).toBeNull()
  })

  test('a failed login does not signal a session expiry', async () => {
    let fired = false
    const listener = () => { fired = true }
    window.addEventListener(UNAUTHORIZED_EVENT, listener)
    server.use(
      http.post('/api/v1/auth/login', () =>
        HttpResponse.json({ error: 'invalid credentials' }, { status: 401 }),
      ),
    )

    await expect(api.post('/api/v1/auth/login', { email: 'x', password: 'y' })).rejects.toMatchObject({ status: 401 })

    expect(fired).toBe(false)
    window.removeEventListener(UNAUTHORIZED_EVENT, listener)
  })
})
