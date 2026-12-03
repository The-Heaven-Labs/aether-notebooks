import type { OnboardingDoc, TourId } from './types'

/**
 * Guides replay handoff. Context tours live on a surface the user may not be
 * on (a dashboard editor, a Permissions panel, the agent panel), so the menu
 * cannot start them in place: it records the intent here, navigates to the
 * context, and the destination's `useTourAutoStart` starts the tour once its
 * data is ready. `sessionStorage` keeps the intent to one tab and one visit.
 */
const REPLAY_KEY = 'aether:tour:replay'

export function requestTourReplay(id: TourId) {
  if (typeof sessionStorage === 'undefined') return
  try {
    sessionStorage.setItem(REPLAY_KEY, id)
  } catch {
    // Storage can be blocked (private mode); the menu still navigates, the
    // tour simply falls back to a normal first-visit auto-start.
  }
  // The destination may already be mounted (the agent panel is always on the
  // page), where no effect re-runs and the flag would sit unread. Tell it now.
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('aether:tour-replay', { detail: id }))
  }
}

/** The requested tour, without consuming it. */
export function readTourReplay(): TourId | null {
  if (typeof sessionStorage === 'undefined') return null
  try {
    return sessionStorage.getItem(REPLAY_KEY) as TourId | null
  } catch {
    return null
  }
}

/** Drops the pending request (after it has been honoured). */
export function clearTourReplay() {
  if (typeof sessionStorage === 'undefined') return
  try {
    sessionStorage.removeItem(REPLAY_KEY)
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/**
 * Where the tour's context lives. `null` means the user is already on the
 * right surface (or must open a panel themselves), so the menu stays put.
 */
export function tourReplayPath(id: TourId, doc: OnboardingDoc | undefined): string | null {
  switch (id) {
    case 'notebook':
      return doc?.starter_notebook_id ? `/notebooks/${doc.starter_notebook_id}` : '/'
    case 'files':
      return '/'
    case 'connectors':
      return '/connectors'
    case 'dashboards':
      return '/dashboards'
    // The Sharing tour lives inside a Permissions panel: land on a notebook so
    // the page can open the panel and consume the replay. Without a notebook
    // there is no surface to land on.
    case 'sharing':
      return doc?.starter_notebook_id ? `/notebooks/${doc.starter_notebook_id}` : null
    // Anchored inside the agent panel, which is available on every page: the
    // shell opens it in response to the replay announcement.
    case 'agents':
      return null
  }
}

/**
 * The "how do I continue" line for a context row. `null` for tours whose
 * context is a page the menu itself navigates to.
 */
export function tourReplayHint(id: TourId): string | null {
  switch (id) {
    case 'dashboards':
      return 'Open a dashboard'
    case 'sharing':
      return "Open a resource's Permissions panel"
    case 'agents':
      return 'Open the agent panel'
    default:
      return null
  }
}

/**
 * Tours whose anchors live on the destination page, so replay can start in
 * place when the user is already there. `notebook` only counts on an actual
 * notebook route: its `/` fallback (no starter yet) has no notebook anchors.
 */
export function startsInPlace(id: TourId, target: string | null): boolean {
  if (!target) return false
  if (id === 'notebook') return target.startsWith('/notebooks/')
  return id === 'files' || id === 'connectors'
}
