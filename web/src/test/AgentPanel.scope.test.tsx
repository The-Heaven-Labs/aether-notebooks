import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { AgentPanel } from '../components/AgentPanel'
import { server } from './server'

const AGENT = {
  id: 'a1',
  org_id: 'org-1',
  name: 'Test Agent',
  skill_ids: [],
  tool_ids: [],
  mcp_server_ids: [],
  mcp_servers: [],
  created_by: 'u1',
  created_at: '2026-09-01T00:00:00Z',
  updated_at: '2026-09-01T00:00:00Z',
}

class MockWebSocket {
  static instances: MockWebSocket[] = []
  static OPEN = 1
  static CLOSED = 3
  url: string
  readyState = MockWebSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }
  send(data: string) { this.sent.push(data) }
  close() { this.readyState = MockWebSocket.CLOSED }
}

const realWebSocket = globalThis.WebSocket
let sessionBodies: Array<Record<string, unknown>> = []

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <AgentPanel notebookId="nb-1" width={360} onResize={() => {}} onClose={() => {}} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  sessionBodies = []
  MockWebSocket.instances = []
  vi.stubGlobal('WebSocket', MockWebSocket)
  localStorage.setItem('aether:lastAgentId', 'a1')
  server.use(
    http.get('/api/v1/agents', () => HttpResponse.json([AGENT])),
    http.get('/api/v1/model-configs', () => HttpResponse.json([])),
    http.get('/api/v1/agents/sessions/:id/usage', () => new HttpResponse(null, { status: 404 })),
    http.get('/api/v1/sessions/:id/messages', () => HttpResponse.json([])),
    http.post('/api/v1/agents/:id/session', async ({ request }) => {
      sessionBodies.push(await request.json() as Record<string, unknown>)
      return HttpResponse.json({ session_id: `new-${sessionBodies.length}`, context_window: 1000 })
    }),
  )
})

afterEach(() => {
  vi.stubGlobal('WebSocket', realWebSocket)
})

describe('AgentPanel chat scope', () => {
  it('defaults to the notebook chat, not the global one', async () => {
    localStorage.setItem('aether:lastSessionId', 'global-s')
    localStorage.setItem('aether:lastSessionId:nb:nb-1', 'nb-s')
    renderPanel()

    await waitFor(() => expect(MockWebSocket.instances.some(i => i.url.includes('/nb-s'))).toBe(true))
    expect(MockWebSocket.instances.some(i => i.url.includes('/global-s'))).toBe(false)
  })

  it('switching to Global restores the global chat', async () => {
    localStorage.setItem('aether:lastSessionId', 'global-s')
    localStorage.setItem('aether:lastSessionId:nb:nb-1', 'nb-s')
    renderPanel()
    await waitFor(() => expect(MockWebSocket.instances.some(i => i.url.includes('/nb-s'))).toBe(true))

    await userEvent.click(screen.getByRole('tab', { name: 'Global' }))

    await waitFor(() => expect(MockWebSocket.instances.some(i => i.url.includes('/global-s'))).toBe(true))
    expect(localStorage.getItem('aether:agentScope')).toBe('global')
  })

  it('New chat in notebook scope creates a notebook-linked session', async () => {
    localStorage.setItem('aether:lastSessionId:nb:nb-1', 'nb-s')
    renderPanel()
    await waitFor(() => expect(screen.getByRole('button', { name: /New chat/ })).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /New chat/ }))

    await waitFor(() => expect(sessionBodies.length).toBe(1))
    expect(sessionBodies[0].notebook_id).toBe('nb-1')
  })

  it('New chat in Global scope is not notebook-linked', async () => {
    localStorage.setItem('aether:lastSessionId:nb:nb-1', 'nb-s')
    renderPanel()
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Global' })).toBeInTheDocument())

    await userEvent.click(screen.getByRole('tab', { name: 'Global' }))
    await waitFor(() => expect(sessionBodies.length).toBeGreaterThan(0))
    // The global scope has no saved chat, so the panel starts a fresh one.
    expect(sessionBodies[sessionBodies.length - 1].notebook_id).toBeNull()
  })
})
