import { describe, test, expect, beforeEach, vi } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { server } from '../test/server'
import { renderWithProviders } from '../test/utils'
import { AgentRunsPage } from './AgentRunsPage'
import type { AgentRun } from '../types/agentRun'

vi.mock('../components/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

function run(overrides: Partial<AgentRun> & Pick<AgentRun, 'run_id' | 'session_id' | 'session_title'>): AgentRun {
  return {
    state: 'running',
    state_since: '2026-01-01T00:00:00Z',
    started_at: '2026-01-01T00:00:00Z',
    elapsed_ms: 1000,
    current_turn: 1,
    max_turns: 30,
    notebook_id: 'nb-1',
    notebook_title: 'nb',
    agent_id: 'agent-1',
    agent_name: 'First Triage Agent',
    model_name: 'deepseek-flash',
    user_id: 'user-1',
    user_email: 'ops@test.com',
    org_id: 'org-1',
    org_name: 'Org',
    tokens: {
      input: 100, output: 10, reasoning: 0, cache_read: 0, subagent_input: 0, subagent_output: 0,
    },
    model_calls: 1,
    message_count: 2,
    last_activity_at: null,
    ...overrides,
  }
}

const RUNS: AgentRun[] = [
  run({ run_id: 'run-1', session_id: 's-1', session_title: 'Alpha' }),
  run({ run_id: 'run-2', session_id: 's-2', session_title: 'Beta' }),
  run({ run_id: 'run-3', session_id: 's-3', session_title: 'Gamma', state: 'cancelling' }),
]

function serveRuns(runs: AgentRun[] = RUNS) {
  server.use(
    http.get('/api/v1/admin/agent-runs', () =>
      HttpResponse.json({ generated_at: '2026-01-01T00:00:00Z', runs }),
    ),
  )
}

beforeEach(() => {
  localStorage.removeItem('aether_is_platform_admin')
  serveRuns()
})

describe('AgentRunsPage notebook link', () => {
  test('the notebook title links to the notebook', async () => {
    renderWithProviders(<AgentRunsPage />)

    const link = (await screen.findAllByRole('link', { name: 'nb' }))[0]
    expect(link).toHaveAttribute('href', '/notebooks/nb-1')
  })

  test('runs without a notebook render plain text, not a dead link', async () => {
    serveRuns([run({ run_id: 'run-9', session_id: 's-9', session_title: 'No book', notebook_id: null, notebook_title: null })])

    renderWithProviders(<AgentRunsPage />)

    expect(await screen.findByText('No notebook')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /notebook/i })).toBeNull()
  })
})

describe('AgentRunsPage bulk stop', () => {
  test('stops every selected run in one request', async () => {
    let posted: unknown = null
    server.use(
      http.post('/api/v1/admin/agent-runs/stop', async ({ request }) => {
        posted = await request.json()
        return HttpResponse.json({
          stopped: 2,
          results: [
            { session_id: 's-1', state: 'cancelling', runs_cancelled: 1 },
            { session_id: 's-2', state: 'cancelling', runs_cancelled: 1 },
          ],
        })
      }),
    )

    renderWithProviders(<AgentRunsPage />)
    await screen.findByText('Alpha')

    fireEvent.click(screen.getByLabelText('Select run Alpha'))
    fireEvent.click(screen.getByLabelText('Select run Beta'))
    expect(screen.getByText('2 runs selected')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Stop 2 selected'))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop 2 runs' }))

    await waitFor(() => expect(posted).toEqual({ session_ids: ['s-1', 's-2'] }))
    expect(await screen.findByText(/Stop requested for 2 runs/)).toBeInTheDocument()
  })

  test('a run already stopping cannot be selected', async () => {
    renderWithProviders(<AgentRunsPage />)
    await screen.findByText('Gamma')

    expect(screen.getByLabelText('Select run Gamma')).toBeDisabled()
  })

  test('select-all covers visible runs only and skips ones already stopping', async () => {
    renderWithProviders(<AgentRunsPage />)
    await screen.findByText('Alpha')

    fireEvent.click(screen.getByLabelText('Select all visible runs'))

    // Two selectable runs exist; the row already in "cancelling" stays out.
    expect(screen.getByText('2 runs selected')).toBeInTheDocument()
    expect(screen.getByLabelText('Select run Alpha')).toBeChecked()
    expect(screen.getByLabelText('Select run Gamma')).not.toBeChecked()

    fireEvent.click(screen.getByLabelText('Deselect all visible runs'))
    expect(screen.queryByText(/selected/)).toBeNull()
  })

  test('reports a partial failure instead of claiming a full batch', async () => {
    server.use(
      http.post('/api/v1/admin/agent-runs/stop', () =>
        HttpResponse.json({
          stopped: 1,
          results: [
            { session_id: 's-1', state: 'cancelling', runs_cancelled: 1 },
            { session_id: 's-2', runs_cancelled: 0, error: 'session not found' },
          ],
        }),
      ),
    )

    renderWithProviders(<AgentRunsPage />)
    await screen.findByText('Alpha')

    fireEvent.click(screen.getByLabelText('Select run Alpha'))
    fireEvent.click(screen.getByLabelText('Select run Beta'))
    fireEvent.click(screen.getByText('Stop 2 selected'))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop 2 runs' }))

    expect(await screen.findByText(/Stop requested for 1 of 2 runs; 1 could not be stopped/)).toBeInTheDocument()
  })
})
