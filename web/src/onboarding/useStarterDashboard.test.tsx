import { StrictMode, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  create: vi.fn(),
}))

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('react-router-dom')
  return { ...actual, useNavigate: () => mocks.navigate }
})

vi.mock('./progressApi', () => ({
  createStarterDashboard: mocks.create,
}))

import { useStarterDashboard } from './useStarterDashboard'

/** StrictMode double-invokes mount effects: the pending/mounted refs must survive. */
const strictWrapper = ({ children }: { children: ReactNode }) => (
  <StrictMode>{children}</StrictMode>
)

describe('useStarterDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.create.mockResolvedValue({ dashboard_id: 'db-1', created: true })
    mocks.navigate.mockReset()
  })

  it('creates the dashboard and navigates to it', async () => {
    const { result } = renderHook(() => useStarterDashboard(), { wrapper: strictWrapper })

    let opened = false
    await act(async () => {
      opened = await result.current.open()
    })

    expect(opened).toBe(true)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledWith('/dashboards/db-1')
    expect(result.current.pending).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it('reports a failure without navigating', async () => {
    mocks.create.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useStarterDashboard())

    let opened = true
    await act(async () => {
      opened = await result.current.open()
    })

    expect(opened).toBe(false)
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(result.current.error).toBe('Could not open the sample dashboard. Try again.')
    expect(result.current.pending).toBe(false)
  })

  it('ignores a second click while the first request is in flight', async () => {
    let resolveCreate!: (value: { dashboard_id: string; created: boolean }) => void
    mocks.create.mockReturnValue(new Promise(resolve => { resolveCreate = resolve }))
    const { result } = renderHook(() => useStarterDashboard())

    let first: Promise<boolean> = Promise.resolve(false)
    let second: Promise<boolean> = Promise.resolve(false)
    act(() => {
      first = result.current.open()
      second = result.current.open()
    })

    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(await second).toBe(false)

    await act(async () => {
      resolveCreate({ dashboard_id: 'db-1', created: true })
      expect(await first).toBe(true)
    })
    expect(mocks.navigate).toHaveBeenCalledWith('/dashboards/db-1')
  })
})
