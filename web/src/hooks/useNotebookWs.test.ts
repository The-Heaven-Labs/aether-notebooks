import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useNotebookWs, shouldFlashExecutingCell, type CellOutputMeta } from './useNotebookWs'

vi.mock('../api/client', () => ({ getToken: () => 'test-token' }))

class MockWebSocket {
  static instances: MockWebSocket[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }
  send() {}
  close() {
    this.onclose?.()
  }
}

function lastSocket(): MockWebSocket {
  const all = MockWebSocket.instances
  if (all.length === 0) throw new Error('no WebSocket created')
  return all[all.length - 1]
}

function emit(sock: MockWebSocket, msg: Record<string, unknown>) {
  act(() => {
    sock.onmessage?.({ data: JSON.stringify(msg) })
  })
}

const RealWebSocket = globalThis.WebSocket

beforeEach(() => {
  MockWebSocket.instances = []
  vi.stubGlobal('WebSocket', MockWebSocket)
})

afterEach(() => {
  vi.stubGlobal('WebSocket', RealWebSocket)
})

async function renderExecutingHook(onCellExecuting: (cellId: string, startedAt?: string, userEmail?: string) => void) {
  const hook = renderHook(() =>
    useNotebookWs('nb-1', undefined, undefined, undefined, undefined, undefined, undefined, onCellExecuting),
  )
  // connect() is deferred via setTimeout(0) in the hook
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10))
  })
  return hook
}

async function renderUpdatedHook(onCellUpdated: (cellId: string, updates: Record<string, unknown>, userEmail?: string) => void) {
  const hook = renderHook(() =>
    useNotebookWs('nb-1', undefined, undefined, onCellUpdated),
  )
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10))
  })
  return hook
}

describe('useNotebookWs cell_updated', () => {
  it('passes agent_updated_at and updated_at through the whitelist', async () => {
    const spy = vi.fn()
    const { unmount } = await renderUpdatedHook(spy)
    emit(lastSocket(), {
      type: 'cell_updated',
      cell_id: 'c1',
      agent_updated_at: '2026-09-14T00:00:00Z',
      updated_at: '2026-09-14T00:00:01Z',
      user_email: 'agent@aether',
    })
    expect(spy).toHaveBeenCalledWith(
      'c1',
      { agent_updated_at: '2026-09-14T00:00:00Z', updated_at: '2026-09-14T00:00:01Z' },
      'agent@aether',
    )
    unmount()
  })

  it('forwards a title-only update without a source key', async () => {
    const spy = vi.fn()
    const { unmount } = await renderUpdatedHook(spy)
    emit(lastSocket(), {
      type: 'cell_updated',
      cell_id: 'c1',
      title: 'Renamed',
      agent_updated_at: '2026-09-14T00:00:00Z',
      updated_at: '2026-09-14T00:00:01Z',
      user_email: 'agent@aether',
    })
    const updates = spy.mock.calls[0][1] as Record<string, unknown>
    expect(updates).toEqual({
      title: 'Renamed',
      agent_updated_at: '2026-09-14T00:00:00Z',
      updated_at: '2026-09-14T00:00:01Z',
    })
    expect('source' in updates).toBe(false)
    unmount()
  })

  it('drops keys outside the whitelist', async () => {
    const spy = vi.fn()
    const { unmount } = await renderUpdatedHook(spy)
    emit(lastSocket(), {
      type: 'cell_updated',
      cell_id: 'c1',
      source: 'SELECT 1',
      unknown_field: 'nope',
      user_email: 'agent@aether',
    })
    expect(spy).toHaveBeenCalledWith('c1', { source: 'SELECT 1' }, 'agent@aether')
    unmount()
  })
})

describe('useNotebookWs reconnect', () => {
  it('calls onReconnect on the second open only', async () => {
    vi.useFakeTimers()
    try {
      const onReconnect = vi.fn()
      const { unmount } = renderHook(() =>
        useNotebookWs('nb-1', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onReconnect),
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })
      const first = lastSocket()
      act(() => first.onopen?.())
      expect(onReconnect).not.toHaveBeenCalled()

      // Drop the socket; the hook reconnects after 3 seconds.
      act(() => first.close())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      const second = lastSocket()
      expect(second).not.toBe(first)
      expect(onReconnect).not.toHaveBeenCalled()

      act(() => second.onopen?.())
      expect(onReconnect).toHaveBeenCalledTimes(1)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not call onReconnect when switching notebooks', async () => {
    const onReconnect = vi.fn()
    const hook = renderHook(
      ({ nb }: { nb: string }) =>
        useNotebookWs(nb, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onReconnect),
      { initialProps: { nb: 'nb-1' } },
    )
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    act(() => lastSocket().onopen?.())
    expect(onReconnect).not.toHaveBeenCalled()

    hook.rerender({ nb: 'nb-2' })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    act(() => lastSocket().onopen?.())
    expect(onReconnect).not.toHaveBeenCalled()
    hook.unmount()
  })
})

describe('useNotebookWs cell_executing', () => {
  it('threads user_email through to onCellExecuting', async () => {
    const spy = vi.fn()
    const { unmount } = await renderExecutingHook(spy)
    emit(lastSocket(), { type: 'cell_executing', cell_id: 'c1', started_at: '2026-09-11T00:00:00Z', user_email: 'agent@aether' })
    expect(spy).toHaveBeenCalledWith('c1', '2026-09-11T00:00:00Z', 'agent@aether')
    unmount()
  })

  it('passes human user_email through unchanged (no forced scroll downstream)', async () => {
    const spy = vi.fn()
    const { unmount } = await renderExecutingHook(spy)
    emit(lastSocket(), { type: 'cell_executing', cell_id: 'c2', started_at: '2026-09-11T00:00:00Z', user_email: 'human@example.com' })
    expect(spy).toHaveBeenCalledWith('c2', '2026-09-11T00:00:00Z', 'human@example.com')
    unmount()
  })

  it('tolerates cell_executing without user_email (legacy user path)', async () => {
    const spy = vi.fn()
    const { unmount } = await renderExecutingHook(spy)
    emit(lastSocket(), { type: 'cell_executing', cell_id: 'c3' })
    expect(spy).toHaveBeenCalledWith('c3', undefined, undefined)
    unmount()
  })
})

describe('useNotebookWs cell_output', () => {
  async function renderOutputHook(spy: (cellId: string, outputs: Array<{ type: string; data: unknown }>, meta: CellOutputMeta) => void) {
    const hook = renderHook(() => useNotebookWs('nb-1', spy))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    return hook
  }

  it('forwards the execution metadata carried by a result', async () => {
    const spy = vi.fn()
    const { unmount } = await renderOutputHook(spy)

    emit(lastSocket(), {
      type: 'cell_output',
      cell_id: 'c1',
      outputs: [{ type: 'table', data: { columns: [], rows: [] } }],
      user_email: 'human@example.com',
      execution_id: 'exec-1',
      total_time_ms: 1200,
      metrics: { connect_time_ms: 4, query_time_ms: 1200, render_time_ms: 2, total_time_ms: 1206 },
      routing: { connector_id: 'conn-1' },
    })

    expect(spy).toHaveBeenCalledWith(
      'c1',
      [{ type: 'table', data: { columns: [], rows: [] } }],
      {
        userEmail: 'human@example.com',
        totalTimeMs: 1200,
        executionId: 'exec-1',
        metrics: { connect_time_ms: 4, query_time_ms: 1200, render_time_ms: 2, total_time_ms: 1206 },
        routing: { connector_id: 'conn-1' },
      },
    )
    unmount()
  })

  it('still delivers results that carry no metadata', async () => {
    const spy = vi.fn()
    const { unmount } = await renderOutputHook(spy)

    emit(lastSocket(), { type: 'cell_output', cell_id: 'c2', outputs: [] })

    expect(spy).toHaveBeenCalledWith('c2', [], {
      userEmail: undefined,
      totalTimeMs: undefined,
      executionId: undefined,
      metrics: undefined,
      routing: undefined,
    })
    unmount()
  })
})

describe('shouldFlashExecutingCell', () => {
  it('scrolls for agent runs', () => {
    expect(shouldFlashExecutingCell('agent@aether', new Set(), 'c1')).toBe(true)
  })

  it('does not scroll for human runs', () => {
    expect(shouldFlashExecutingCell('human@example.com', new Set(), 'c1')).toBe(false)
  })

  it('does not scroll without a user_email', () => {
    expect(shouldFlashExecutingCell(undefined, new Set(), 'c1')).toBe(false)
  })

  it('does not scroll for locally initiated runs', () => {
    expect(shouldFlashExecutingCell('agent@aether', new Set(['c1']), 'c1')).toBe(false)
  })
})
