import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { screen, fireEvent, waitFor, act } from '@testing-library/react'
import { Route, Routes, useNavigate } from 'react-router-dom'
import type { ReactNode } from 'react'
import { http, HttpResponse } from 'msw'
import { server } from '../test/server'
import { renderWithProviders } from '../test/utils'
import { NotebookPage } from './NotebookPage'
import { subscribeTourEvents } from '../onboarding/events'

// The page orchestrates execution and routing; the cell/editor internals are
// irrelevant here, so heavy children are replaced with probe components.
vi.mock('../components/AppShell', () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock('../components/Cell', () => ({
  Cell: ({ cell, onRun, onSourceChange, routing, running, onCancel }: {
    cell: { id: string; source: string; connector_id?: string; outputs?: Array<{ type: string; data: unknown }> }
    onRun: (cellId: string) => void
    onSourceChange: (cellId: string, source: string) => void
    routing?: { connector_name?: string }
    running?: boolean | number
    onCancel?: (cellId: string) => void
  }) => (
    <div
      id={`cell-${cell.id}`}
      data-testid={`cell-${cell.id}`}
      data-connector={cell.connector_id ?? 'inherit'}
      data-running={running ? 'true' : 'false'}
    >
      <button type="button" onClick={() => onRun(cell.id)}>{`Run ${cell.id}`}</button>
      {/* Mirrors the real Cell: a running badge and, when cancellable, the stop control. */}
      {running ? <span data-testid={`running-${cell.id}`}>Running…</span> : null}
      {running && onCancel ? (
        <button type="button" onClick={() => onCancel(cell.id)} aria-label="Cancel query">Cancel query</button>
      ) : null}
      <button type="button" onClick={() => onSourceChange(cell.id, `${cell.source} + edit`)}>{`Edit ${cell.id}`}</button>
      <span data-testid={`cell-source-${cell.id}`}>{cell.source}</span>
      {routing?.connector_name && <span>{`endpoint ${routing.connector_name}`}</span>}
      {(cell.outputs ?? [])
        .filter((output) => output.type === 'error')
        .map((output, index) => (
          <span key={index}>{String(output.data)}</span>
        ))}
    </div>
  ),
  collabCache: new Map(),
  focusCellEditorEnd: vi.fn(),
  updateCellScroll: vi.fn(),
}))

vi.mock('../components/CollaboratorAvatars', () => ({
  CollaboratorAvatars: () => null,
}))

const CELL_1 = {
  id: 'cell-1', notebook_id: 'nb-1', position: 0, type: 'code' as const, language: 'sql',
  source: 'SELECT 1', outputs: [], source_visible: true, cell_collapsed: false,
}
const CELL_2 = { ...CELL_1, id: 'cell-2', position: 1, connector_id: 'c-2' }

// The notebook's connector (c-1) and the connector assigned to cell-2 (c-2).
const CONNECTORS = [
  {
    id: 'c-1', org_id: 'org-1', name: 'CH RO', type: 'clickhouse',
    warehouse_id: 'wh-fallback', can_use: true, created_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'c-2', org_id: 'org-1', name: 'CH RW', type: 'clickhouse',
    warehouse_id: 'wh-fallback', can_use: true, created_at: '2026-01-01T00:00:00Z',
  },
]

const NOTEBOOK = {
  id: 'nb-1', org_id: 'org-1', title: 'Warehouse Notebook', description: '',
  parameters: [], connector_id: 'c-1', cells: [CELL_1, CELL_2],
  created_by: 'user-1', created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  can_edit: true, can_run: true, can_share: true,
}

const ROUTING = {
  warehouse_id: 'wh-1', warehouse_name: 'Analytics WH',
  connector_id: 'c-2', connector_name: 'CH RW', ch_user: 'aether_ab12_u_ef34',
}

function renderNotebook() {
  return renderWithProviders(
    <Routes>
      <Route path="/notebooks/:id" element={<NotebookPage />} />
    </Routes>,
    { initialPath: '/notebooks/nb-1' },
  )
}

// Minimal WebSocket stand-in so tests can push cell_output broadcasts into the
// page's real useNotebookWs handler.
class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  readyState = 0
  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }
  send() {}
  close() {
    this.readyState = 3
  }
}

function dispatchCellOutput(cellId: string, userEmail: string, executionId?: string, routing?: unknown) {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  if (!ws) throw new Error('no WebSocket instance was created')
  act(() => {
    ws.onmessage?.({
      data: JSON.stringify({
        type: 'cell_output',
        cell_id: cellId,
        outputs: [],
        user_email: userEmail,
        ...(executionId ? { execution_id: executionId } : {}),
        ...(routing ? { routing } : {}),
      }),
    })
  })
}

/** Pushes a `cell_updated` broadcast (non-agent: no source, by design). */
function dispatchCellUpdated(cellId: string, updates: Record<string, unknown>, userEmail = 'user-1') {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  if (!ws) throw new Error('no WebSocket instance was created')
  act(() => {
    ws.onmessage?.({
      data: JSON.stringify({ type: 'cell_updated', cell_id: cellId, ...updates, user_email: userEmail }),
    })
  })
}

/** One accepted asynchronous run: which cell, and the id the browser named. */
type ExecuteRun = { cellId: string; executionId: string }

/**
 * The asynchronous contract: the browser asks for 202 and names the run, the
 * server echoes that id, and the completion broadcast carries it back so the
 * page can attribute the result to its own run.
 */
function executeHandlerAsyncWithRouting(runs: ExecuteRun[]) {
  return http.post('/api/v1/notebooks/:id/cells/:cellId/execute', async ({ request, params }) => {
    executeCalls++
    executeBodies.push(await request.json() as Record<string, unknown>)
    // Without this header the server would answer with the full result instead.
    expect(request.headers.get('Prefer')).toBe('respond-async')
    const executionId = request.headers.get('X-Aether-Execution-Id') ?? 'server-generated'
    runs.push({ cellId: String(params.cellId), executionId })
    return HttpResponse.json({ status: 'running', execution_id: executionId }, { status: 202 })
  })
}

function executeHandlerWithRouting() {
  return http.post('/api/v1/notebooks/:id/cells/:cellId/execute', async ({ request }) => {
    executeCalls++
    executeBodies.push(await request.json() as Record<string, unknown>)
    return HttpResponse.json({
      outputs: [],
      metrics: { connect_time_ms: 1, query_time_ms: 2, render_time_ms: 3, total_time_ms: 6 },
      routing: ROUTING,
    })
  })
}

// Execute calls captured by the current test; reset in beforeEach.
let executeBodies: Array<Record<string, unknown>> = []
let executeCalls = 0

beforeEach(() => {
  localStorage.clear()
  executeBodies = []
  executeCalls = 0
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  server.use(
    http.get('/api/v1/notebooks/nb-1', () => HttpResponse.json(NOTEBOOK)),
    http.get('/api/v1/connectors', () => HttpResponse.json(CONNECTORS)),
    http.put('/api/v1/notebooks/:id/cells/:cellId', () => HttpResponse.json({ ok: true })),
    http.post('/api/v1/notebooks/:id/cells/:cellId/execute', async ({ request }) => {
      executeCalls++
      executeBodies.push(await request.json() as Record<string, unknown>)
      return HttpResponse.json({ outputs: [], metrics: { connect_time_ms: 1, query_time_ms: 2, render_time_ms: 3, total_time_ms: 6 } })
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('NotebookPage warehouse routing', () => {
  test('sends no pinned flag on execute', async () => {
    renderNotebook()
    fireEvent.click(await screen.findByRole('button', { name: 'Run cell-1' }))

    await waitFor(() => expect(executeBodies).toHaveLength(1))
    expect(executeBodies[0]).not.toHaveProperty('pinned')
    expect(executeBodies[0]).toEqual({ parameters: {} })
  })

  test("a runner's own WS cell_output broadcast does not clear the routing chip", async () => {
    localStorage.setItem('aether_token', 'test-token')
    const runs: ExecuteRun[] = []
    server.use(executeHandlerAsyncWithRouting(runs))

    renderNotebook()
    fireEvent.click(await screen.findByRole('button', { name: 'Run cell-1' }))
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    await waitFor(() => expect(runs).toHaveLength(1))

    dispatchCellOutput('cell-1', 'user-1', runs[0].executionId, ROUTING)

    // The broadcast is the same run over the second transport: its routing is
    // applied and kept.
    expect(await screen.findByText('endpoint CH RW')).toBeInTheDocument()
  })

  test('a collaborator WS cell_output clears the routing chip', async () => {
    localStorage.setItem('aether_token', 'test-token')
    const runs: ExecuteRun[] = []
    server.use(executeHandlerAsyncWithRouting(runs))

    renderNotebook()
    fireEvent.click(await screen.findByRole('button', { name: 'Run cell-1' }))
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    await waitFor(() => expect(runs).toHaveLength(1))

    dispatchCellOutput('cell-1', 'user-1', runs[0].executionId, ROUTING)
    expect(await screen.findByText('endpoint CH RW')).toBeInTheDocument()

    dispatchCellOutput('cell-1', 'bob@test.com', 'someone-elses-execution-id', ROUTING)

    await waitFor(() => expect(screen.queryByText('endpoint CH RW')).toBeNull())
  })

  test('a failed re-run clears the routing chip from the previous run', async () => {
    server.use(executeHandlerWithRouting())
    renderNotebook()

    fireEvent.click(await screen.findByRole('button', { name: 'Run cell-1' }))
    expect(await screen.findByText('endpoint CH RW')).toBeInTheDocument()

    server.use(
      http.post('/api/v1/notebooks/:id/cells/:cellId/execute', () =>
        HttpResponse.json({ error: 'query failed' }, { status: 500 }),
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Run cell-1' }))

    expect(await screen.findByText('query failed')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('endpoint CH RW')).toBeNull())
  })

  test("an own-run broadcast without routing clears the previous run's chip", async () => {
    localStorage.setItem('aether_token', 'test-token')
    const runs: ExecuteRun[] = []
    server.use(executeHandlerAsyncWithRouting(runs))

    renderNotebook()
    fireEvent.click(await screen.findByRole('button', { name: 'Run cell-1' }))
    await waitFor(() => expect(runs).toHaveLength(1))
    dispatchCellOutput('cell-1', 'user-1', runs[0].executionId, ROUTING)
    expect(await screen.findByText('endpoint CH RW')).toBeInTheDocument()

    // A second run of the same cell fails: its completion carries no routing,
    // so the chip from the run before must not survive it.
    fireEvent.click(screen.getByRole('button', { name: 'Run cell-1' }))
    await waitFor(() => expect(runs).toHaveLength(2))
    dispatchCellOutput('cell-1', 'user-1', runs[1].executionId)

    await waitFor(() => expect(screen.queryByText('endpoint CH RW')).toBeNull())
  })
})

describe('NotebookPage asynchronous execution', () => {
  test('"run all" waits for the socket instead of the response', async () => {
    localStorage.setItem('aether_token', 'test-token')
    const runs: ExecuteRun[] = []
    server.use(executeHandlerAsyncWithRouting(runs))

    renderNotebook()
    fireEvent.click(await screen.findByRole('button', { name: /Run All/ }))

    await waitFor(() => expect(runs).toHaveLength(1))
    expect(runs[0].cellId).toBe('cell-1')

    // The first run is only accepted, not finished: nothing may start behind it.
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20) }) })
    expect(runs).toHaveLength(1)

    dispatchCellOutput('cell-1', 'user-1', runs[0].executionId, ROUTING)

    await waitFor(() => expect(runs).toHaveLength(2))
    expect(runs[1].cellId).toBe('cell-2')
  })

  test('a 202 keeps the cell running until its broadcast arrives', async () => {
    localStorage.setItem('aether_token', 'test-token')
    const runs: ExecuteRun[] = []
    server.use(executeHandlerAsyncWithRouting(runs))

    renderNotebook()
    expect(await screen.findByTestId('cell-cell-1')).toHaveAttribute('data-running', 'false')

    fireEvent.click(await screen.findByRole('button', { name: 'Run cell-1' }))
    await waitFor(() => expect(runs).toHaveLength(1))

    // The response merely accepted the run: the cell is still running, and it
    // is cancellable.
    expect(screen.getByTestId('cell-cell-1')).toHaveAttribute('data-running', 'true')
    expect(screen.getByTestId('running-cell-1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel query' })).toBeInTheDocument()

    dispatchCellOutput('cell-1', 'user-1', runs[0].executionId, ROUTING)

    await waitFor(() => expect(screen.queryByTestId('running-cell-1')).toBeNull())
    expect(screen.getByTestId('cell-cell-1')).toHaveAttribute('data-running', 'false')
  })

  test('the execution id decides attribution, not the pending cell', async () => {
    localStorage.setItem('aether_token', 'test-token')
    const runs: ExecuteRun[] = []
    server.use(executeHandlerAsyncWithRouting(runs))

    renderNotebook()
    const runButton = await screen.findByRole('button', { name: 'Run cell-1' })

    fireEvent.click(runButton)
    await waitFor(() => expect(runs).toHaveLength(1))
    dispatchCellOutput('cell-1', 'user-1', runs[0].executionId, ROUTING)
    expect(await screen.findByText('endpoint CH RW')).toBeInTheDocument()

    // A second run of the same cell is still pending when a broadcast for a
    // different execution arrives: the id decides, not the cell.
    fireEvent.click(runButton)
    await waitFor(() => expect(runs).toHaveLength(2))
    expect(screen.getByTestId('running-cell-1')).toBeInTheDocument()

    dispatchCellOutput('cell-1', 'bob@test.com', 'someone-elses-execution-id', ROUTING)

    await waitFor(() => expect(screen.queryByText('endpoint CH RW')).toBeNull())

    // That message did not belong to run B: B is still tracked, so its own
    // completion applies its routing. A cell-level "is something pending here"
    // check would have swallowed the foreign message instead.
    dispatchCellOutput('cell-1', 'user-1', runs[1].executionId, ROUTING)
    expect(await screen.findByText('endpoint CH RW')).toBeInTheDocument()
  })
})

describe('NotebookPage cell connector inheritance', () => {
  test('a new code cell inherits the notebook connector instead of pinning it', async () => {
    server.use(
      http.post('/api/v1/notebooks/:id/cells', async ({ request }) => {
        const body = await request.json() as Record<string, unknown>
        return HttpResponse.json({
          id: 'cell-new', notebook_id: 'nb-1', position: 2,
          type: body.type, language: body.language, source: '',
          outputs: [], source_visible: true, cell_collapsed: false,
          created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
        }, { status: 201 })
      }),
    )
    renderNotebook()

    fireEvent.click(await screen.findByRole('button', { name: '+ Code Cell' }))

    const created = await screen.findByTestId('cell-cell-new')
    // No cell-level connector: it inherits the notebook's connector, so a
    // later notebook-level change applies to it.
    expect(created).toHaveAttribute('data-connector', 'inherit')
  })
})

describe('NotebookPage loading state', () => {
  test('shows a loading template with no edit controls until the notebook resolves', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    server.use(
      http.get('/api/v1/notebooks/nb-1', async () => {
        await gate
        return HttpResponse.json(NOTEBOOK)
      }),
    )
    renderNotebook()

    expect(await screen.findByRole('status', { name: /loading notebook/i })).toBeInTheDocument()
    // No cell/editor chrome is interactive before the payload arrives (#309).
    expect(screen.queryByRole('button', { name: 'Run cell-1' })).toBeNull()
    expect(screen.queryByTestId('cell-cell-1')).toBeNull()

    release()
    expect(await screen.findByTestId('cell-cell-1')).toBeInTheDocument()
  })
})

describe('NotebookPage cell source stability', () => {
  test('an unrelated cell_updated broadcast does not revert an already-saved cell', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      localStorage.setItem('aether_token', 'test-token')
      const savedAt = '2026-01-01T00:00:10Z'
      let puts = 0
      server.use(
        http.put('/api/v1/notebooks/:id/cells/:cellId', async ({ request }) => {
          puts++
          const body = await request.json() as { source: string }
          // The real handler returns the persisted cell, including the DB
          // updated_at the page uses as its save watermark.
          return HttpResponse.json({ ...CELL_1, source: body.source, updated_at: savedAt })
        }),
      )
      renderNotebook()
      fireEvent.click(await screen.findByRole('button', { name: 'Edit cell-1' }))
      expect(await screen.findByTestId('cell-source-cell-1')).toHaveTextContent('SELECT 1 + edit')

      await act(async () => { vi.advanceTimersByTime(1600) })
      await waitFor(() => expect(puts).toBe(1))

      // Another cell's save broadcasts cell_updated. The page re-merges every
      // cell from the notebook query cache; cell-1's cached source must be the
      // saved text, otherwise the merge resurrects its pre-edit source.
      dispatchCellUpdated('cell-2', { updated_at: '2026-01-01T00:00:12Z' })

      await waitFor(() => expect(screen.getByTestId('cell-source-cell-1')).toHaveTextContent('SELECT 1 + edit'))
    } finally {
      vi.useRealTimers()
    }
  })
})

// A same-notebook palette hit navigates via react-router (pushState), which
// fires no `hashchange`; the page must re-read the router location's hash.
function HashNavButton({ to }: { to: string }) {
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate(to)}>jump to cell</button>
}

describe('NotebookPage hash deep-link', () => {
  test('re-navigating to #cell-<id> on a mounted page scrolls and flashes the cell', async () => {
    // jsdom has no scrollIntoView.
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof Element.prototype.scrollIntoView

    renderWithProviders(
      <>
        <HashNavButton to="/notebooks/nb-1#cell-cell-2" />
        <Routes>
          <Route path="/notebooks/:id" element={<NotebookPage />} />
        </Routes>
      </>,
      { initialPath: '/notebooks/nb-1' },
    )

    const cell = await screen.findByTestId('cell-cell-2')
    // Mounted without a hash: nothing has scrolled yet.
    const callsBefore = scrollIntoView.mock.calls.length

    // The same-page push updates the URL but fires no `hashchange`; only the
    // router location change can re-trigger the scroll + flash.
    fireEvent.click(screen.getByRole('button', { name: 'jump to cell' }))

    await waitFor(() => expect(scrollIntoView.mock.calls.length).toBeGreaterThan(callsBefore))
    expect(cell).toHaveClass('cell-flash')
  })
})

describe('NotebookPage tour hooks', () => {
  let events: string[] = []
  let unsubscribe: () => void = () => {}
  let posts: Array<Record<string, unknown>> = []

  beforeEach(() => {
    events = []
    posts = []
    unsubscribe = subscribeTourEvents(e => events.push(e))
    server.use(
      http.post('/api/v1/notebooks/:id/cells', async ({ request }) => {
        const body = await request.json() as { type: string; position?: number }
        posts.push({ ...body })
        return HttpResponse.json({
          ...CELL_1, id: 'cell-new', type: body.type, source: '', position: body.position ?? 0,
        })
      }),
    )
  })

  afterEach(() => { unsubscribe() })

  test('anchors the add-cell bar after the first code cell, on its + Code button', async () => {
    renderNotebook()
    await screen.findByTestId('cell-cell-1')

    // Every cell renders its own bar; only the one after the first code cell is
    // the tour anchor, and it lives on the button so "Do it for me" can press it.
    const anchors = document.querySelectorAll('[data-tour="notebook.addCell"]')
    expect(anchors).toHaveLength(1)
    expect(anchors[0].tagName).toBe('BUTTON')
    expect(anchors[0]).toHaveTextContent('+ Code')
    expect(anchors[0].closest('[data-cell-id]')?.getAttribute('data-cell-id')).toBe('cell-1')
  })

  test('adds after the example cell and emits cell.added only for code', async () => {
    renderNotebook()
    await screen.findByTestId('cell-cell-1')

    fireEvent.click(document.querySelector<HTMLElement>('[data-tour="notebook.addCell"]')!)
    await waitFor(() => expect(posts).toHaveLength(1))
    // cell-1 is the example at position 0: the new cell lands directly after it,
    // never above the intro.
    expect(posts[0]).toMatchObject({ type: 'code', position: 1 })
    await waitFor(() => expect(events).toEqual(['cell.added']))

    // The step's copy asks for a code cell, so a text cell must not advance it.
    fireEvent.click(document.querySelector<HTMLElement>('[data-tour="notebook.addCell"]')!.nextElementSibling as HTMLElement)
    await waitFor(() => expect(posts).toHaveLength(2))
    expect(posts[1]).toMatchObject({ type: 'text', position: 1 })
    expect(events).toEqual(['cell.added'])
  })
})
