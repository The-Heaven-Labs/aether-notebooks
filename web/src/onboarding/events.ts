import { useEffect, useRef } from 'react'
import type { TourEventName } from './types'

type Listener = (event: TourEventName) => void

const listeners = new Set<Listener>()

/**
 * Emits one of the small set of app events a tour can advance on. Producers
 * call this unconditionally; with no tour active it is a no-op.
 *
 * A listener that throws must never break the producing path (a tour bug
 * cannot fail a cell run), so every call is isolated.
 */
export function emitTourEvent(event: TourEventName) {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch (err) {
      console.error('[tour] event listener failed', err)
    }
  }
}

export function subscribeTourEvents(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Subscribes a component callback without re-subscribing on every render. */
export function useTourEvent(handler: (event: TourEventName) => void) {
  const ref = useRef(handler)
  useEffect(() => {
    ref.current = handler
  })
  useEffect(() => subscribeTourEvents(e => ref.current(e)), [])
}
