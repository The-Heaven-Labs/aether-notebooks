import { useEffect, useRef } from 'react'
import { clearTourReplay, readTourReplay } from './replay'
import { useTours } from './TourProvider'
import type { TourId } from './types'

/**
 * Starts a tour the first time its context is entered, once. The provider's
 * tryAutoStart owns the durable decision (a real refetch, unseen or resumable,
 * not legacy, no active tour, no pending write); this hook only guarantees a
 * single attempt per mount. Mark `fired` only after a successful start so a
 * transient refetch failure is retried on the next entry.
 *
 * The local `canAutoStart` gate keeps a finished tour from even asking the
 * provider to refetch: entering Files after skipping its tour must not spend a
 * GET.
 *
 * A Guides replay is different: the menu records the id in sessionStorage and
 * navigates here, so this hook honours it with a force start (replays always
 * begin at step 1) once the page data and the progress document are ready.
 */
export function useTourAutoStart(id: TourId, ready: boolean) {
  const { tryAutoStart, canAutoStart, start, ready: progressReady } = useTours()
  const fired = useRef(false)

  // A context that is already mounted (the agent panel lives on every page)
  // never re-runs the mount effect, so the Guides menu's flag would go unread.
  // `requestTourReplay` announces the intent as well; honour it in place.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onReplay = (event: Event) => {
      if ((event as CustomEvent<TourId>).detail !== id) return
      if (!ready) return
      // Leave the flag for the mount effect if the progress document is not
      // loaded yet: this listener is registered for the lifetime of the mount
      // and an event that arrives too early must not be consumed.
      if (!progressReady) return
      clearTourReplay()
      fired.current = true
      start(id, { force: true })
    }
    window.addEventListener('aether:tour-replay', onReplay)
    return () => window.removeEventListener('aether:tour-replay', onReplay)
  }, [id, ready, progressReady, start])

  useEffect(() => {
    if (fired.current || !ready) return
    // A replay needs the cached progress document, because start() reads it.
    if (!progressReady) return

    if (readTourReplay() === id) {
      clearTourReplay()
      // Claim the mount even if start() declines (a tour already active): the
      // request has been honoured and must not fire again on a later render.
      fired.current = true
      start(id, { force: true })
      return
    }

    if (!canAutoStart(id)) return
    let cancelled = false
    void tryAutoStart(id).then((started) => {
      if (!cancelled && started) fired.current = true
    })
    return () => { cancelled = true }
  }, [id, ready, progressReady, tryAutoStart, canAutoStart, start])
}
