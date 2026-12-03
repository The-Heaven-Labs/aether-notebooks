import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, act, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query'
import { AuthContext } from '../hooks/useAuth'
import type { OnboardingDoc, TourId } from './types'
import { TOURS } from './tours'

const store = vi.hoisted(() => ({
  docs: {} as Record<string, OnboardingDoc>,
  currentUser: 'user-a',
  fail: false,
  failPatch: false,
  delay: 0,
  getCalls: 0,
  patchAttempts: 0,
}))

function emptyDocLiteral(): OnboardingDoc {
  return {
    version: 1,
    legacy: false,
    tours: {},
    starter_notebook_id: '',
    starter_dashboard_id: '',
    checklist_dismissed: false,
  }
}

vi.mock('./progressApi', () => ({
  getOnboarding: async () => {
    store.getCalls += 1
    if (store.fail) throw new Error('offline')
    return structuredClone(store.docs[store.currentUser] ?? emptyDocLiteral())
  },
  patchOnboarding: async (patch: {
    tour?: string
    status?: 'seen' | 'completed' | 'skipped'
    step?: number
    checklist_dismissed?: boolean
  }) => {
    store.patchAttempts += 1
    // The request is addressed to the user who was signed in when it was sent.
    const user = store.currentUser
    if (store.delay > 0) await new Promise(resolve => setTimeout(resolve, store.delay))
    if (store.failPatch) throw new Error('patch offline')
    const doc = store.docs[user] ?? emptyDocLiteral()
    if (patch.tour) {
      const tours = { ...doc.tours } as Record<string, { status?: string; step?: number } | undefined>
      const current = tours[patch.tour] ?? { status: 'seen' }
      tours[patch.tour] = {
        ...current,
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.step !== undefined ? { step: patch.step } : {}),
      }
      store.docs[user] = { ...doc, tours: tours as OnboardingDoc['tours'] }
    }
    if (patch.checklist_dismissed !== undefined) {
      store.docs[user] = { ...doc, checklist_dismissed: patch.checklist_dismissed }
    }
    return structuredClone(store.docs[user] ?? doc)
  },
  createStarterNotebook: async () => ({ notebook_id: 'nb-1', created: true }),
}))

import { TourProvider, useTours } from './TourProvider'

// Module scope on purpose: one QueryClient shared across renders, like the app,
// so cache-scoping bugs (stale entries, cross-user leaks) actually surface.
const qc = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})

const USER_A = 'user-a'
const USER_B = 'user-b'

function emptyDoc(): OnboardingDoc {
  return {
    version: 1,
    legacy: false,
    tours: {},
    starter_notebook_id: '',
    starter_dashboard_id: '',
    checklist_dismissed: false,
  }
}

function authValue(userID: string) {
  return {
    user: { user_id: userID, org_id: 'org-1', role: 'editor' },
    isAuthenticated: true,
    login: async () => {},
    register: async () => null,
    logout: () => {},
    loginWithToken: () => {},
  }
}

function wrapperFor(userID = USER_A) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={qc}>
        <AuthContext.Provider value={authValue(userID)}>
          <TourProvider>{children}</TourProvider>
        </AuthContext.Provider>
      </QueryClientProvider>
    )
  }
}

const tour = (id: TourId) => {
  const found = TOURS.find(t => t.id === id)
  if (!found) throw new Error(`missing tour ${id}`)
  return found
}

/** The mock server's document for a user (defaults to the active test user). */
function serverDoc(userID = USER_A): OnboardingDoc {
  return store.docs[userID] ?? emptyDoc()
}

function resetStore() {
  store.docs = { [USER_A]: emptyDoc(), [USER_B]: emptyDoc() }
  store.currentUser = USER_A
  store.fail = false
  store.failPatch = false
  store.delay = 0
  store.getCalls = 0
  store.patchAttempts = 0
}

async function renderTours(userID = USER_A) {
  store.currentUser = userID
  const view = renderHook(() => useTours(), { wrapper: wrapperFor(userID) })
  await waitFor(() => expect(view.result.current.ready).toBe(true))
  return view
}

/**
 * Renders without remounting the provider, so a test can change the signed-in
 * user in place and exercise the provider's own user-change reset.
 */
function renderToursWithMutableUser(initial: string) {
  let currentUser = initial
  store.currentUser = initial
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <AuthContext.Provider value={authValue(currentUser)}>
        <TourProvider>{children}</TourProvider>
      </AuthContext.Provider>
    </QueryClientProvider>
  )
  const view = renderHook(() => useTours(), { wrapper: Wrapper })
  const setUser = (userID: string) => {
    store.currentUser = userID
    currentUser = userID
    view.rerender()
  }
  return { ...view, setUser }
}

/** Fires the same focus transition TanStack listens for. */
function triggerFocus() {
  focusManager.setFocused(false)
  focusManager.setFocused(true)
}

describe('TourProvider', () => {
  beforeEach(() => {
    localStorage.clear()
    resetStore()
  })

  afterEach(() => {
    cleanup()
    qc.clear()
    focusManager.setFocused(undefined)
  })

  it('starts unseen tours and advances through steps', async () => {
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    expect(result.current.active).toEqual({ id: 'files', index: 0 })
    act(() => result.current.next())
    expect(result.current.active?.index).toBe(1)
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'seen', step: 1 }))
  })

  it('skips durably and does not auto-start a skipped tour', async () => {
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    act(() => result.current.skip())
    expect(result.current.active).toBeNull()
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'skipped', step: 0 }))
    expect(result.current.status('files')).toBe('skipped')
    expect(result.current.canAutoStart('files')).toBe(false)
  })

  it('completes on the last step', async () => {
    const steps = tour('files').steps.length
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    // Walking the whole tour: one step per transition.
    act(() => {
      for (let i = 1; i < steps; i += 1) result.current.next()
    })
    act(() => result.current.next())
    expect(result.current.active).toBeNull()
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'completed', step: steps }))
    expect(result.current.status('files')).toBe('completed')
  })

  it('resumes at a stored seen step', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'seen', step: 1 } } }
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    expect(result.current.active).toEqual({ id: 'files', index: 1 })
    // Resuming is not a new transition, so nothing is written.
    expect(store.patchAttempts).toBe(0)
  })

  it('ignores a stored step when the tour was skipped or completed', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'completed', step: 1 } } }
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    expect(result.current.active).toEqual({ id: 'files', index: 0 })
  })

  it('auto-starts a seen tour from its stored step', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'seen', step: 2 } } }
    const { result } = await renderTours()
    expect(result.current.canAutoStart('files')).toBe(true)

    let started = false
    await act(async () => {
      started = await result.current.tryAutoStart('files')
    })

    expect(started).toBe(true)
    expect(result.current.active).toEqual({ id: 'files', index: 2 })
    // Resuming is not a new transition: nothing is written.
    expect(store.patchAttempts).toBe(0)
  })

  it('does not auto-start a seen tour without a real resume point', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'seen', step: 0 } } }
    const { result } = await renderTours()
    expect(result.current.canAutoStart('files')).toBe(false)
    expect(await result.current.tryAutoStart('files')).toBe(false)
    expect(result.current.active).toBeNull()
  })

  it('force restarts at zero and at jumps to a step', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'seen', step: 1 } } }
    const { result } = await renderTours()

    act(() => result.current.start('files', { force: true }))
    expect(result.current.active?.index).toBe(0)
    act(() => result.current.skip())
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'skipped', step: 0 }))

    act(() => result.current.start('files', { at: 1 }))
    expect(result.current.active?.index).toBe(1)
  })

  it('clamps a non-finite at to the first step', async () => {
    const { result } = await renderTours()
    act(() => result.current.start('files', { at: Number.NaN }))
    expect(result.current.active?.index).toBe(0)
  })

  it('backs up without going below the first step', async () => {
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    act(() => result.current.back())
    expect(result.current.active?.index).toBe(0)
    act(() => result.current.next())
    act(() => result.current.back())
    expect(result.current.active?.index).toBe(0)
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'seen', step: 0 }))
  })

  it('complete closes explicitly and persists completion', async () => {
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    act(() => result.current.next())
    act(() => result.current.complete())
    expect(result.current.active).toBeNull()
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'completed', step: 2 }))
  })

  it('replaying a completed tour and skipping keeps it completed', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'completed', step: 2 } } }
    const { result } = await renderTours()
    act(() => result.current.start('files'))
    act(() => result.current.skip())
    expect(result.current.active).toBeNull()
    expect(serverDoc().tours.files).toEqual({ status: 'completed', step: 2 })
    expect(store.patchAttempts).toBe(0)
  })

  it('dismisses the checklist durably', async () => {
    const { result } = await renderTours()
    act(() => result.current.dismissChecklist())
    await waitFor(() => expect(result.current.doc?.checklist_dismissed).toBe(true))
    await waitFor(() => expect(serverDoc().checklist_dismissed).toBe(true))
  })

  it('does not write the checklist before a document exists', async () => {
    store.fail = true
    const { result } = renderHook(() => useTours(), { wrapper: wrapperFor() })
    act(() => result.current.dismissChecklist())
    await waitFor(() => expect(result.current.unavailable).toBe(true))
    expect(store.patchAttempts).toBe(0)
  })

  it('suppresses auto-start when the kill switch is set', async () => {
    localStorage.setItem('aether:onboarding:disabled', '1')
    const { result } = await renderTours()
    expect(result.current.canAutoStart('files')).toBe(false)
    expect(await result.current.tryAutoStart('files')).toBe(false)
    expect(result.current.active).toBeNull()
  })

  it('auto-starts tours for legacy accounts too', async () => {
    store.docs[USER_A] = { ...emptyDoc(), legacy: true }
    const { result } = await renderTours()
    expect(result.current.canAutoStart('files')).toBe(true)

    let started = false
    await act(async () => {
      started = await result.current.tryAutoStart('files')
    })

    expect(started).toBe(true)
    expect(result.current.active).toEqual({ id: 'files', index: 0 })
  })

  it('reports unavailable when the progress request fails', async () => {
    store.fail = true
    const { result } = renderHook(() => useTours(), { wrapper: wrapperFor() })
    await waitFor(() => expect(result.current.unavailable).toBe(true))
    expect(result.current.ready).toBe(false)
    expect(result.current.canAutoStart('files')).toBe(false)
    act(() => result.current.start('files'))
    expect(result.current.active).toBeNull()
  })

  it('starts a deep-linked tour only once the query has loaded', async () => {
    const { result } = renderHook(() => useTours(), { wrapper: wrapperFor() })
    act(() => result.current.start('files'))
    expect(result.current.active).toBeNull()
    await waitFor(() => expect(result.current.ready).toBe(true))
    act(() => result.current.start('files'))
    expect(result.current.active).toEqual({ id: 'files', index: 0 })
  })

  it('ignores a second start in the same tick', async () => {
    const { result } = await renderTours()
    act(() => {
      result.current.start('files')
      result.current.start('connectors')
    })
    expect(result.current.active).toEqual({ id: 'files', index: 0 })
    expect(result.current.status('connectors')).toBe('unseen')
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'seen', step: 0 }))
    expect(serverDoc().tours.connectors).toBeUndefined()
  })

  it('refetches before auto-starting so a stale unseen cache cannot rewrite a skip', async () => {
    const { result } = await renderTours()
    expect(result.current.status('files')).toBe('unseen')
    expect(result.current.canAutoStart('files')).toBe(true)

    // Another tab persisted a durable skip after this tab loaded. staleTime
    // keeps this tab's cache at "unseen".
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'skipped' } } }
    expect(result.current.status('files')).toBe('unseen')

    let started = true
    await act(async () => {
      started = await result.current.tryAutoStart('files')
    })

    expect(started).toBe(false)
    expect(result.current.active).toBeNull()
    await waitFor(() => expect(result.current.status('files')).toBe('skipped'))
    expect(store.patchAttempts).toBe(0)
    expect(serverDoc().tours.files).toEqual({ status: 'skipped' })
  })

  it('starts only one tour for concurrent auto-start calls', async () => {
    const { result } = await renderTours()

    let started: boolean[] = []
    await act(async () => {
      started = await Promise.all([
        result.current.tryAutoStart('files'),
        result.current.tryAutoStart('files'),
      ])
    })

    expect(started.sort()).toEqual([false, true])
    expect(store.patchAttempts).toBe(1)
    expect(result.current.active?.id).toBe('files')
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'seen', step: 0 }))
  })

  it('does not refetch or start while a tour runs or a write is pending', async () => {
    const { result } = await renderTours()
    const baseline = store.getCalls

    act(() => result.current.start('files'))
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'seen', step: 0 }))

    let started = true
    await act(async () => {
      started = await result.current.tryAutoStart('connectors')
    })
    expect(started).toBe(false)
    expect(store.getCalls).toBe(baseline)
    expect(result.current.active?.id).toBe('files')

    // Closing the tour starts a pending write; the gate must hold until it
    // lands, otherwise a refetch would clobber the optimistic skip.
    store.delay = 80
    act(() => result.current.skip())
    expect(result.current.active).toBeNull()
    await act(async () => {
      started = await result.current.tryAutoStart('connectors')
    })
    expect(started).toBe(false)
    expect(store.getCalls).toBe(baseline)
    expect(result.current.status('files')).toBe('skipped')
    expect(serverDoc().tours.connectors).toBeUndefined()

    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'skipped', step: 0 }))
    await new Promise(resolve => setTimeout(resolve, 10))
  })

  it('keeps per-user progress independent', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'skipped', step: 0 } } }
    const first = await renderTours(USER_A)
    await waitFor(() => expect(first.result.current.status('files')).toBe('skipped'))
    first.unmount()

    const second = await renderTours(USER_B)
    expect(second.result.current.status('files')).toBe('unseen')
    expect(qc.getQueryData(['onboarding', USER_B])).toBeDefined()
    // The user-less key must never exist; if the key ignored the user, both
    // users would share (and leak) one entry.
    expect(qc.getQueryData(['onboarding'])).toBeUndefined()
  })

  it('clears the active tour when the user changes in place', async () => {
    const { result, setUser } = renderToursWithMutableUser(USER_A)
    await waitFor(() => expect(result.current.ready).toBe(true))
    act(() => result.current.start('files'))
    expect(result.current.active).toEqual({ id: 'files', index: 0 })

    setUser(USER_B)

    await waitFor(() => expect(result.current.active).toBeNull())
    await waitFor(() => expect(qc.getQueryData(['onboarding', USER_B])).toBeDefined())
    expect(result.current.status('files')).toBe('unseen')
  })

  it('does not apply a write that settles after a user switch', async () => {
    const { result, setUser } = renderToursWithMutableUser(USER_A)
    await waitFor(() => expect(result.current.ready).toBe(true))

    store.delay = 60
    act(() => result.current.start('files'))
    await waitFor(() => expect(store.patchAttempts).toBe(1))

    // Switch users while A's write is still in flight.
    setUser(USER_B)
    await waitFor(() => expect(qc.getQueryData(['onboarding', USER_B])).toBeDefined())

    await waitFor(() => expect(store.docs[USER_A].tours.files).toEqual({ status: 'seen', step: 0 }))
    await new Promise(resolve => setTimeout(resolve, 20))

    // The settled write belongs to A: B's cache and server document stay clean.
    expect(qc.getQueryData<OnboardingDoc>(['onboarding', USER_B])?.tours.files).toBeUndefined()
    expect(store.docs[USER_B].tours.files).toBeUndefined()
    expect(result.current.active).toBeNull()
  })

  it('rolls back to the exact server document when writes and refetches fail', async () => {
    const { result } = await renderTours()
    const confirmed = structuredClone(serverDoc())
    store.failPatch = true
    store.fail = true

    act(() => result.current.start('files'))
    await waitFor(() => expect(store.patchAttempts).toBe(3)) // one try + two retries
    act(() => result.current.next())
    await waitFor(() => expect(store.patchAttempts).toBe(6))

    await waitFor(() => expect(result.current.status('files')).toBe('unseen'))
    expect(qc.getQueryData(['onboarding', USER_A])).toEqual(confirmed)
    expect(result.current.ready).toBe(true)
    expect(result.current.unavailable).toBe(false)
    expect(serverDoc().tours.files).toBeUndefined()
  })

  it('keeps the cached document when a background refetch fails', async () => {
    store.docs[USER_A] = { ...emptyDoc(), tours: { files: { status: 'seen', step: 1 } } }
    const { result } = await renderTours()
    expect(result.current.status('files')).toBe('seen')

    store.fail = true
    triggerFocus()
    // Initial load plus the failing refetch and its one retry.
    await waitFor(() => expect(store.getCalls).toBe(3))

    expect(result.current.ready).toBe(true)
    expect(result.current.unavailable).toBe(false)
    expect(result.current.status('files')).toBe('seen')
    expect(result.current.doc?.tours.files).toEqual({ status: 'seen', step: 1 })
  })

  it('does not auto-start when the confirming refetch fails', async () => {
    const { result } = await renderTours()
    store.fail = true

    let started = true
    await act(async () => {
      started = await result.current.tryAutoStart('files')
    })

    expect(started).toBe(false)
    expect(result.current.active).toBeNull()
    expect(serverDoc().tours.files).toBeUndefined()
    expect(store.patchAttempts).toBe(0)
  })

  it('refetches on focus only when no tour is running and no write is pending', async () => {
    const { result } = await renderTours()
    const baseline = store.getCalls

    // An active tour suppresses the refetch.
    act(() => result.current.start('files'))
    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'seen', step: 0 }))
    triggerFocus()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(store.getCalls).toBe(baseline)

    // A pending write suppresses it too, even with no active tour.
    store.delay = 80
    act(() => result.current.skip())
    expect(result.current.active).toBeNull()
    triggerFocus()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(store.getCalls).toBe(baseline)
    expect(result.current.status('files')).toBe('skipped')

    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'skipped', step: 0 }))
    // Let the settlement callbacks drain before focusing.
    await new Promise(resolve => setTimeout(resolve, 20))

    triggerFocus()
    await waitFor(() => expect(store.getCalls).toBeGreaterThan(baseline))
  })

  it('keeps rapid transitions ordered and never applies a stale response', async () => {
    const steps = tour('files').steps.length
    const { result } = await renderTours()
    // Every queued PATCH takes this long, so earlier responses settle while the
    // newest write is still in flight.
    store.delay = 100

    act(() => {
      // Jump to the last step in one call rather than stepping through the
      // whole tour: the ordering claim only needs two staggered writes (the
      // "seen" write and the completion), whatever the tour's length is.
      result.current.start('files', { at: steps - 1 })
      result.current.next() // last step: completes
      result.current.back() // no-op once completed
    })
    expect(result.current.active).toBeNull()

    // Two writes have started, the completion is still pending. An older
    // response must not roll the cached document back to an earlier step.
    await waitFor(() => expect(store.patchAttempts).toBe(2), { interval: 5 })
    // Give the just-settled older write time to apply before checking.
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(store.patchAttempts).toBe(2)
    expect(qc.getQueryData<OnboardingDoc>(['onboarding', USER_A])?.tours.files).toEqual({
      status: 'completed',
      step: steps,
      completed_at: expect.any(String),
    })

    await waitFor(() => expect(serverDoc().tours.files).toEqual({ status: 'completed', step: steps }))
    await waitFor(() => expect(result.current.status('files')).toBe('completed'))
    await waitFor(() => expect(qc.getQueryData(['onboarding', USER_A])).toEqual(serverDoc()))
  })
})

describe('useTours outside a provider', () => {
  it('returns a stable disabled shape instead of throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { result, rerender } = renderHook(() => useTours())

      expect(result.current.ready).toBe(false)
      expect(result.current.unavailable).toBe(true)
      expect(result.current.doc).toBeUndefined()
      expect(result.current.active).toBeNull()
      expect(result.current.status('files')).toBe('unseen')
      expect(result.current.canAutoStart('files')).toBe(false)
      expect(await result.current.tryAutoStart('files')).toBe(false)

      // Mutations are no-ops; none may throw outside the shell.
      act(() => {
        result.current.start('files')
        result.current.next()
        result.current.back()
        result.current.skip()
        result.current.complete()
        result.current.dismissChecklist()
        result.current.retry()
      })
      expect(result.current.active).toBeNull()

      // The same object is reused so effects depending on it stay stable.
      const first = result.current
      rerender()
      expect(result.current).toBe(first)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})
