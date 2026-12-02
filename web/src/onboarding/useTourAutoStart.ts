import { useEffect, useRef } from 'react'
import { useTours } from './TourProvider'
import type { TourId } from './types'

/**
 * Starts a tour the first time its context is entered, once. The provider's
 * tryAutoStart owns the durable decision (a real refetch, unseen, not legacy,
 * no active tour, no pending write); this hook only guarantees a single
 * attempt per mount. Mark `fired` only after a successful start so a transient
 * refetch failure is retried on the next entry.
 *
 * The local `status` gate keeps a finished tour from even asking the provider
 * to refetch: entering Files after skipping its tour must not spend a GET.
 */
export function useTourAutoStart(id: TourId, ready: boolean) {
  const { tryAutoStart, status } = useTours()
  const fired = useRef(false)
  useEffect(() => {
    if (fired.current || !ready) return
    if (status(id) !== 'unseen') return
    let cancelled = false
    void tryAutoStart(id).then((started) => {
      if (!cancelled && started) fired.current = true
    })
    return () => { cancelled = true }
  }, [id, ready, tryAutoStart, status])
}
