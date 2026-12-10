import { act, screen, fireEvent, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { AgentRunsPage } from '../pages/AgentRunsPage'
import { server } from './server'
import { renderWithProviders, viewerUser } from './utils'
import type { AgentRun } from '../types/agentRun'

const RUN: AgentRun = {
  run_id: 'run-1',
  session_id: 'sess-1',
  state: 'running',
  state_since: '2026-12-10T12:00:00Z',
  started_at: '2026-12-10T12:00:00Z',
  elapsed_ms: 125000,
  current_turn: 3,
  max_turns: 90,
  session_title: 'Churn investigation',
  notebook_id: null,
  notebook_title: null,
  agent_id: 'agent-1',
  agent_name: 'Analytics',
  model_name: 'claude-sonnet',
  user_id: 'user-1',
  user_email: 'nova@heaven-labs.com',
  org_id: 'org-1',
  org_name: 'Heaven Labs',
  tokens: { input: 1200, output: 340, reasoning: 120, cache_read: 900, subagent_input: 0, subagent_output: 0 },
  model_calls: 4,
  message_count: 11,
  last_activity_at: '2026-12-10T12:01:00Z',
}

const OTHER_RUN: AgentRun = {
  ...RUN,
  run_id: 'run-2',
  session_id: 'sess-2',
  state: 'waiting_answer',
  session_title: 'Refund sweep',
  agent_id: 'agent-2',
  agent_name: 'Support',
}

function serveRuns(runs: AgentRun[]) {
  server.use(
    http.get('/api/v1/admin/agent-runs', () =>
      HttpResponse.json({ generated_at: '2026-12-10T12:02:00Z', runs }),
    ),
  )
}

beforeEach(() => {
  localStorage.removeItem('aether_is_platform_admin')
  serveRuns([RUN])
})

test('renders live run identifiers and metrics', async () => {
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live' })
  expect(await screen.findByText('Churn investigation')).toBeInTheDocument()
  expect(screen.getByText(/nova@heaven-labs.com/)).toBeInTheDocument()
  expect(screen.getByRole('cell', { name: /Analytics/ })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Stop run' })).toBeInTheDocument()
})

test('stops a run after confirmation', async () => {
  let stoppedSession = ''
  server.use(
    http.post('/api/v1/admin/agent-runs/:sessionId/stop', ({ params }) => {
      stoppedSession = String(params.sessionId)
      return HttpResponse.json({ session_id: stoppedSession, state: 'cancelling', runs_cancelled: 1 })
    }),
  )
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live' })
  fireEvent.click(await screen.findByRole('button', { name: 'Stop run' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
  await waitFor(() => expect(stoppedSession).toBe('sess-1'))
})

test('non-admins see the access notice and no table', () => {
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live', user: viewerUser() })
  expect(screen.getByText(/admin access required/i)).toBeInTheDocument()
  expect(screen.queryByText('Churn investigation')).not.toBeInTheDocument()
})

test('filters the polled runs by state and by agent', async () => {
  serveRuns([RUN, OTHER_RUN])
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live' })

  // Both runs are listed before any filter is applied.
  expect(await screen.findByText('Churn investigation')).toBeInTheDocument()
  expect(screen.getByText('Refund sweep')).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Stop run' })).toHaveLength(2)

  fireEvent.change(screen.getByLabelText('Filter by state'), { target: { value: 'waiting_answer' } })
  expect(screen.getByText('Refund sweep')).toBeInTheDocument()
  expect(screen.queryByText('Churn investigation')).not.toBeInTheDocument()

  fireEvent.change(screen.getByLabelText('Filter by state'), { target: { value: '' } })
  fireEvent.change(screen.getByLabelText('Filter by agent'), { target: { value: 'agent-1' } })
  expect(screen.getByText('Churn investigation')).toBeInTheDocument()
  expect(screen.queryByText('Refund sweep')).not.toBeInTheDocument()

  fireEvent.change(screen.getByLabelText('Filter by agent'), { target: { value: '' } })
  expect(screen.getByText('Refund sweep')).toBeInTheDocument()
})

test('reports a filtered-empty result without denying that runs are active', async () => {
  renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live' })
  expect(await screen.findByText('Churn investigation')).toBeInTheDocument()

  fireEvent.change(screen.getByLabelText('Filter by state'), { target: { value: 'cancelling' } })
  expect(screen.getByText('No runs match the selected filters')).toBeInTheDocument()
  expect(screen.queryByText('No agent runs are active')).not.toBeInTheDocument()
})

test('refetches the run list on the poll interval', async () => {
  let calls = 0
  server.use(
    http.get('/api/v1/admin/agent-runs', () => {
      calls += 1
      return HttpResponse.json({ generated_at: '2026-12-10T12:02:00Z', runs: [RUN] })
    }),
  )

  vi.useFakeTimers()
  try {
    renderWithProviders(<AgentRunsPage />, { initialPath: '/agents/live' })
    // Flush the initial load: msw resolves on microtasks, which fake timers
    // only advance through the async timer API.
    for (let i = 0; i < 5; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    }
    expect(calls).toBe(1)

    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    for (let i = 0; i < 5; i++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    }
    expect(calls).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})
