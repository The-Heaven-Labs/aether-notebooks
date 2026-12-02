import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { useTourAutoStart } from './useTourAutoStart'

const mocks = vi.hoisted(() => ({
  tryAutoStart: vi.fn(),
  status: vi.fn(),
}))

vi.mock('./TourProvider', () => ({
  useTours: () => ({ tryAutoStart: mocks.tryAutoStart, status: mocks.status }),
}))

describe('useTourAutoStart', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does not refetch a tour that is already skipped or completed', async () => {
    mocks.status.mockReturnValue('skipped')
    renderHook(() => useTourAutoStart('files', true))
    await waitFor(() => expect(mocks.status).toHaveBeenCalledWith('files'))
    expect(mocks.tryAutoStart).not.toHaveBeenCalled()
  })

  it('does not attempt before progress is ready', async () => {
    mocks.status.mockReturnValue('unseen')
    renderHook(() => useTourAutoStart('files', false))
    await Promise.resolve()
    expect(mocks.status).not.toHaveBeenCalled()
    expect(mocks.tryAutoStart).not.toHaveBeenCalled()
  })

  it('attempts exactly once when the tour is unseen', async () => {
    mocks.status.mockReturnValue('unseen')
    mocks.tryAutoStart.mockResolvedValue(true)
    renderHook(() => useTourAutoStart('files', true))
    await waitFor(() => expect(mocks.tryAutoStart).toHaveBeenCalledTimes(1))
    expect(mocks.tryAutoStart).toHaveBeenCalledWith('files')
  })
})
