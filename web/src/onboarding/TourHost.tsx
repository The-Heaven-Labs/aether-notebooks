import { useEffect } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { useTours } from './TourProvider'
import { TourOverlay } from './TourOverlay'
import { FirstRunRedirect } from './FirstRunRedirect'
import { TOURS } from './tours'

/** The first-run deep-link value the redirect appends. */
const FIRST_RUN_PARAM = 'first-notebook'

/**
 * Mounts the onboarding surfaces once, inside the authenticated shell: the
 * first-run redirect and the active tour's overlay. Tours own their own
 * `data-tour` anchors; the host only bridges the router and the provider.
 */
export function TourHost() {
  const { doc, active, ready, start, next, back, skip } = useTours()
  const { pathname } = useLocation()
  const [params, setParams] = useSearchParams()
  const tour = active ? TOURS.find(t => t.id === active.id) : undefined

  // Deep-link start. The param is removed so a re-render (or a later nav to
  // the same URL) cannot start the tour again; `start` is itself idempotent
  // while a tour is active.
  useEffect(() => {
    if (!ready || active) return
    if (params.get('tour') !== FIRST_RUN_PARAM) return
    start('notebook', { force: true })
    const nextParams = new URLSearchParams(params)
    nextParams.delete('tour')
    setParams(nextParams, { replace: true })
  }, [ready, active, params, setParams, start])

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
