import { describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { emitTourEvent, subscribeTourEvents, useTourEvent } from './events'
import { TOUR_ANCHOR } from './anchors'
import type { TourEventName } from './types'

describe('tour events', () => {
  it('notifies subscribers until they unsubscribe', () => {
    const seen: string[] = []
    const off = subscribeTourEvents(e => seen.push(e))
    emitTourEvent('cell.run')
    emitTourEvent('cell.added')
    off()
    emitTourEvent('cell.view.changed')
    expect(seen).toEqual(['cell.run', 'cell.added'])
  })

  it('isolates subscribers from each other', () => {
    const a: string[] = []
    const b: string[] = []
    const offA = subscribeTourEvents(e => a.push(e))
    const offB = subscribeTourEvents(e => b.push(e))
    emitTourEvent('session.created')
    offA()
    offB()
    expect(a).toEqual(['session.created'])
    expect(b).toEqual(['session.created'])
  })

  it('contains a throwing listener so producers and other listeners survive', () => {
    const seen: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const offBoom = subscribeTourEvents(() => { throw new Error('boom') })
    const offSeen = subscribeTourEvents(e => seen.push(e))
    try {
      expect(() => emitTourEvent('slash.opened')).not.toThrow()
      expect(seen).toEqual(['slash.opened'])
      expect(error).toHaveBeenCalled()
    } finally {
      offBoom()
      offSeen()
      error.mockRestore()
    }
  })

  it('useTourEvent runs the latest handler and stops after unmount', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender, unmount } = renderHook(
      ({ handler }: { handler: (event: TourEventName) => void }) => useTourEvent(handler),
      { initialProps: { handler: first } },
    )
    rerender({ handler: second })
    emitTourEvent('cell.run')
    expect(second).toHaveBeenCalledWith('cell.run')
    expect(first).not.toHaveBeenCalled()
    unmount()
    emitTourEvent('cell.added')
    expect(second).toHaveBeenCalledTimes(1)
  })
})

describe('tour anchors', () => {
  it('every anchor value is a unique string', () => {
    const values: string[] = Object.values(TOUR_ANCHOR).flatMap(group => Object.values(group))
    expect(values.length).toBeGreaterThan(0)
    expect(new Set(values).size).toBe(values.length)
    for (const value of values) expect(typeof value).toBe('string')
  })
})
