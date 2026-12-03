import { useEffect, useRef } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useTours } from './TourProvider'
import { TourOverlay } from './TourOverlay'
import { FirstRunRedirect } from './FirstRunRedirect'
import { createStarterNotebook } from './progressApi'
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
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const openingStarterNotebook = useRef(false)
  const tour = active ? TOURS.find(t => t.id === active.id) : undefined

  // Deep-link start. `?tour=<id>` (or the legacy `first-notebook`) announces a
  // replay through the same handoff the Guides menu uses, so a link can target
  // any tour — including ones that live inside a panel: the surface opens
  // itself in response to the announcement and its own hook starts the tour.
  // The param is removed so a re-render cannot start it again.
  //
  // A Notebook tour link without a notebook (`/?tour=notebook`) is portable:
  // it opens the recipient's own starter notebook first, so the same link
  // works for everyone instead of pointing at one specific notebook id.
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

    if (id === 'notebook' && !pathname.startsWith('/notebooks/')) {
      if (openingStarterNotebook.current) return
      openingStarterNotebook.current = true
      void createStarterNotebook()
        .then(({ notebook_id }) => navigate(`/notebooks/${notebook_id}`, { replace: true }))
        .catch(() => { openingStarterNotebook.current = false })
    }
  }, [ready, active, params, setParams, pathname, navigate])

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
