import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { onboardingDisabled } from './killSwitch'
import { createStarterNotebook } from './progressApi'
import type { OnboardingDoc } from './types'

/** The first-run redirect happens at most once per browser session. */
const REDIRECTED = 'aether:firstLightRedirected'

interface Props {
  doc: OnboardingDoc | undefined
  pathname: string
}

function alreadyRedirected(): boolean {
  if (typeof sessionStorage === 'undefined') return false
  try {
    return sessionStorage.getItem(REDIRECTED) === '1'
  } catch {
    return false
  }
}

function markRedirected() {
  try {
    sessionStorage.setItem(REDIRECTED, '1')
  } catch {
    // The ref still prevents a second redirect within this mount.
  }
}

/**
 * Sends a first-run user from the landing page to their starter notebook,
 * once per browser session. Deep links are never hijacked: only `/` qualifies,
 * and a user with any notebook tour progress is left alone.
 */
export function FirstRunRedirect({ doc, pathname }: Props) {
  const navigate = useNavigate()
  const started = useRef(false)

  useEffect(() => {
    if (!doc || started.current) return
    if (doc.legacy) return
    if (doc.tours?.notebook) return
    if (pathname !== '/') return
    if (onboardingDisabled()) return
    if (alreadyRedirected()) return

    started.current = true
    markRedirected()

    const open = (notebookId: string) =>
      navigate(`/notebooks/${notebookId}?tour=first-notebook`, { replace: true })

    // The server hands back the notebook it already created on a previous
    // visit; only a first call needs the POST.
    if (doc.starter_notebook_id) {
      open(doc.starter_notebook_id)
      return
    }
    void createStarterNotebook()
      .then(({ notebook_id }) => open(notebook_id))
      .catch(() => {
        // The Files surface carries the fallback (start-here card).
      })
  }, [doc, pathname, navigate])

  return null
}
