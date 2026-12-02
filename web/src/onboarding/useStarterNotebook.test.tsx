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
  createStarterNotebook: mocks.create,
}))

import { useStarterNotebook } from './useStarterNotebook'

/** StrictMode double-invokes mount effects: the pending/mounted refs must survive. */
const strictWrapper = ({ children }: { children: ReactNode }) => (
  <StrictMode>{children}</StrictMode>
)

describe('useStarterNotebook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.create.mockResolvedValue({ notebook_id: 'nb-1', created: true })
    mocks.navigate.mockReset()
  })

  it('creates the notebook and navigates to it', async () => {
    const { result } = renderHook(() => useStarterNotebook())

    let opened = false
    await act(async () => {
      opened = await result.current.open()
    })

    expect(opened).toBe(true)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledWith('/notebooks/nb-1')
    expect(result.current.pending).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it('reports a failure without navigating', async () => {
    mocks.create.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useStarterNotebook())

    let opened = true
    await act(async () => {
      opened = await result.current.open()
    })

    expect(opened).toBe(false)
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(result.current.error).toBe('Could not open the sample notebook. Try again.')
    expect(result.current.pending).toBe(false)
  })

  it('ignores a second click while the first request is in flight', async () => {
    let resolveCreate!: (value: { notebook_id: string; created: boolean }) => void
    mocks.create.mockReturnValue(new Promise(resolve => { resolveCreate = resolve }))
    const { result } = renderHook(() => useStarterNotebook())

    let first: Promise<boolean> = Promise.resolve(false)
    let second: Promise<boolean> = Promise.resolve(false)
    act(() => {
      first = result.current.open()
      second = result.current.open()
    })

    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(await second).toBe(false)

    await act(async () => {
      resolveCreate({ notebook_id: 'nb-1', created: true })
      expect(await first).toBe(true)
    })

    expect(mocks.navigate).toHaveBeenCalledWith('/notebooks/nb-1')
    expect(result.current.pending).toBe(false)
  })

  it('does not navigate after the caller unmounts', async () => {
    let resolveCreate!: (value: { notebook_id: string; created: boolean }) => void
    mocks.create.mockReturnValue(new Promise(resolve => { resolveCreate = resolve }))
    const { result, unmount } = renderHook(() => useStarterNotebook())

    let opened: Promise<boolean> = Promise.resolve(false)
    act(() => {
      opened = result.current.open()
    })
    unmount()

    await act(async () => {
      resolveCreate({ notebook_id: 'nb-1', created: true })
      expect(await opened).toBe(true)
    })

    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('navigates on success under StrictMode', async () => {
    const { result } = renderHook(() => useStarterNotebook(), { wrapper: strictWrapper })

    let opened = false
    await act(async () => {
      opened = await result.current.open()
    })

    expect(opened).toBe(true)
    expect(mocks.navigate).toHaveBeenCalledWith('/notebooks/nb-1')
  })

  it('reports a failure and resets pending under StrictMode', async () => {
    mocks.create.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useStarterNotebook(), { wrapper: strictWrapper })

    let opened = true
    await act(async () => {
      opened = await result.current.open()
    })

    expect(opened).toBe(false)
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(result.current.error).toBe('Could not open the sample notebook. Try again.')
    expect(result.current.pending).toBe(false)
  })
})
