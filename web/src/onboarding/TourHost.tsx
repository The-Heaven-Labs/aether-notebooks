import { useEffect } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { useTours } from './TourProvider'
import { TourOverlay } from './TourOverlay'
import { FirstRunRedirect } from './FirstRunRedirect'
import { requestTourReplay } from './replay'
import { TOURS } from './tours'
import type { TourId } from './types'

/** The first-run deep-link value the redirect appends. */
const FIRST_RUN_PARAM = 'first-notebook'

/**
 * Mounts the onboarding surfaces once, inside the authenticated shell: the
 * first-run redirect and the active tour's overlay. Tours own their own
 * `data-tour` anchors; the host only bridges the router and the provider.
 */
export function TourHost() {
  const { doc, active, ready, next, back, skip } = useTours()
  const { pathname } = useLocation()
  const [params, setParams] = useSearchParams()
  const tour = active ? TOURS.find(t => t.id === active.id) : undefined

  // Deep-link start. `?tour=<id>` (or the legacy `first-notebook`) announces a
  // replay through the same handoff the Guides menu uses, so a link can target
  // any tour — including ones that live inside a panel: the surface opens
  // itself in response to the announcement and its own hook starts the tour.
  // The param is removed so a re-render cannot start it again.
  useEffect(() => {
    if (!ready || active) return
    const requested = params.get('tour')
    if (!requested) return
    const id = (requested === FIRST_RUN_PARAM ? 'notebook' : requested) as TourId
    if (!TOURS.some(t => t.id === id)) return
    requestTourReplay(id)
    const nextParams = new URLSearchParams(params)
    nextParams.delete('tour')
    setParams(nextParams, { replace: true })
  }, [ready, active, params, setParams])

  return (
    <>
      <FirstRunRedirect doc={doc} pathname={pathname} />
      {tour && active && (
        <TourOverlay
          tour={tour}
          index={active.index}
          onNext={next}
          onBack={back}
          onSkip={skip}
        />
      )}
    </>
  )
}
