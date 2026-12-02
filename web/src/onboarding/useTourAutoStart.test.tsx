import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { requestTourReplay, readTourReplay } from './replay'
import { useTourAutoStart } from './useTourAutoStart'

const mocks = vi.hoisted(() => ({
  tryAutoStart: vi.fn(),
  canAutoStart: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  progressReady: true,
}))

vi.mock('./TourProvider', () => ({
  useTours: () => ({
    tryAutoStart: mocks.tryAutoStart,
    canAutoStart: mocks.canAutoStart,
    start: mocks.start,
    status: mocks.status,
    ready: mocks.progressReady,
  }),
}))

describe('useTourAutoStart', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    mocks.progressReady = true
    mocks.canAutoStart.mockReturnValue(true)
  })

  it('does not refetch a tour that is already skipped or completed', async () => {
    mocks.status.mockReturnValue('skipped')
    mocks.canAutoStart.mockReturnValue(false)
    renderHook(() => useTourAutoStart('files', true))
    await waitFor(() => expect(mocks.canAutoStart).toHaveBeenCalledWith('files'))
    expect(mocks.tryAutoStart).not.toHaveBeenCalled()
  })

  it('does not attempt before progress is ready', async () => {
    renderHook(() => useTourAutoStart('files', false))
    await Promise.resolve()
    expect(mocks.canAutoStart).not.toHaveBeenCalled()
    expect(mocks.tryAutoStart).not.toHaveBeenCalled()
  })

  it('attempts exactly once when the tour is unseen', async () => {
    mocks.tryAutoStart.mockResolvedValue(true)
    renderHook(() => useTourAutoStart('files', true))
    await waitFor(() => expect(mocks.tryAutoStart).toHaveBeenCalledTimes(1))
    expect(mocks.tryAutoStart).toHaveBeenCalledWith('files')
  })

  it('honours a Guides replay flag once and clears it', async () => {
    requestTourReplay('sharing')
    renderHook(() => useTourAutoStart('sharing', true))

    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith('sharing', { force: true }))
    expect(readTourReplay()).toBeNull()
    // The replay path never spends a refetch.
    expect(mocks.tryAutoStart).not.toHaveBeenCalled()

    // A later mount of the same tour must not replay again.
    mocks.start.mockClear()
    renderHook(() => useTourAutoStart('sharing', true))
    await Promise.resolve()
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it('starts a replay when its context is already mounted', async () => {
    mocks.tryAutoStart.mockResolvedValue(false)
    renderHook(() => useTourAutoStart('agents', true))
    // The mount itself finds no pending request.
    await waitFor(() => expect(mocks.tryAutoStart).toHaveBeenCalledWith('agents'))
    expect(mocks.start).not.toHaveBeenCalled()

    act(() => requestTourReplay('agents'))

    expect(mocks.start).toHaveBeenCalledWith('agents', { force: true })
    expect(readTourReplay()).toBeNull()
  })

  it('leaves a replay meant for another tour alone', async () => {
    requestTourReplay('agents')
    mocks.tryAutoStart.mockResolvedValue(true)
    renderHook(() => useTourAutoStart('files', true))

    await waitFor(() => expect(mocks.tryAutoStart).toHaveBeenCalledWith('files'))
    expect(mocks.start).not.toHaveBeenCalled()
    expect(readTourReplay()).toBe('agents')
  })
})
