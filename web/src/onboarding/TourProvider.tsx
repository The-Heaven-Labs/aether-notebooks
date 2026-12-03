import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AuthContext } from '../hooks/useAuth'
import { onboardingDisabled } from './killSwitch'
import { getOnboarding, patchOnboarding, type OnboardingPatch } from './progressApi'
import { TOURS } from './tours'
import type { OnboardingDoc, TourId, TourProgress, TourStatus } from './types'

export interface ActiveTour {
  id: TourId
  index: number
}

export type TourViewStatus = TourStatus | 'unseen'

export interface StartTourOptions {
  /** Ignore the stored resume point and restart from the first step. */
  force?: boolean
  /** Jump straight to a step (0-based), clamped to the tour's range. */
  at?: number
}

interface ToursContextValue {
  /** The progress document has loaded. */
  ready: boolean
  /** The progress document could not be loaded at all; auto-start stays off. */
  unavailable: boolean
  doc: OnboardingDoc | undefined
  active: ActiveTour | null
  status: (id: TourId) => TourViewStatus
  /**
   * Synchronous UI gate (Guides availability etc.). Auto-start must use
   * `tryAutoStart`, which re-reads the server before deciding; the cached
   * document may be stale while `staleTime` keeps it looking fresh.
   */
  canAutoStart: (id: TourId) => boolean
  /**
   * Refetches progress from the server and starts `id` only if it is still
   * unseen there, or "seen" with a mid-tour step to resume. Returns whether a
   * tour was started.
   */
  tryAutoStart: (id: TourId) => Promise<boolean>
  /** Re-reads progress after a failed load (the Guides "Try again" action). */
  retry: () => void
  start: (id: TourId, opts?: StartTourOptions) => void
  next: () => void
  back: () => void
  skip: () => void
  complete: () => void
  dismissChecklist: () => void
}

const ToursContext = createContext<ToursContextValue | null>(null)

/**
 * Stable stand-in for consumers rendered outside the provider (the top bar in
 * unit tests, isolated previews). Onboarding is simply off: progress reads are
 * empty and every mutation is a no-op, so nothing throws and nothing starts.
 * The object is module-scoped so effects depending on its callbacks do not
 * re-run on every render.
 */
const DISABLED_TOURS: ToursContextValue = {
  ready: false,
  unavailable: true,
  doc: undefined,
  active: null,
  status: () => 'unseen',
  canAutoStart: () => false,
  tryAutoStart: async () => false,
  retry: () => {},
  start: () => {},
  next: () => {},
  back: () => {},
  skip: () => {},
  complete: () => {},
  dismissChecklist: () => {},
}

/** The fallback is expected in isolation tests; warn once per outside consumer. */
// eslint-disable-next-line react-refresh/only-export-components -- the provider and its consumer hook are one module by design
export function useTours(): ToursContextValue {
  const ctx = useContext(ToursContext)
  const warned = useRef(false)
  useEffect(() => {
    if (ctx || warned.current || !import.meta.env.DEV) return
    warned.current = true
    console.warn('useTours used outside TourProvider; onboarding is disabled.')
  }, [ctx])
  return ctx ?? DISABLED_TOURS
}

function findTour(id: TourId) {
  return TOURS.find(t => t.id === id)
}

/**
 * A "seen" tour left mid-way has a real resume point. Step 0 means "no resume
 * point" (the tour was only opened); a step at/after the end is a completed
 * run whose status write has not landed yet.
 */
function isResumable(
  progress: TourProgress | undefined,
  length: number,
): progress is TourProgress & { status: 'seen'; step: number } {
  return (
    progress?.status === 'seen' &&
    typeof progress.step === 'number' &&
    progress.step > 0 &&
    progress.step < length
  )
}

/** Merges one PATCH's fields into a document, mirroring the server's merge. */
function mergeDoc(prev: OnboardingDoc, patch: OnboardingPatch): OnboardingDoc {
  const next: OnboardingDoc = { ...prev, tours: { ...prev.tours } }
  if (patch.tour) {
    const current = next.tours[patch.tour] ?? { status: 'seen' as const }
    next.tours[patch.tour] = {
      ...current,
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.step !== undefined ? { step: patch.step } : {}),
      ...(patch.status === 'completed' ? { completed_at: new Date().toISOString() } : {}),
    }
  }
  if (patch.checklist_dismissed !== undefined) {
    next.checklist_dismissed = patch.checklist_dismissed
  }
  return next
}

export function TourProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient()
  // Read the context directly: useAuth() throws outside an AuthProvider and
  // the provider must stay renderable in isolation (tests, previews).
  const userID = useContext(AuthContext)?.user?.user_id ?? 'anon'
  // Progress is per-user. Sharing one cache entry on the module-level
  // QueryClient would leak the previous account's tours after logout.
  const key = useMemo(() => ['onboarding', userID] as const, [userID])

  const [active, setActive] = useState<ActiveTour | null>(null)
  // Mirrors `active` synchronously: two calls in the same tick (a rapid
  // "next next" or a second start) must see the first call's effect.
  const activeRef = useRef<ActiveTour | null>(null)
  // Tours attempted in this mount. Prevents repeat attempts within a mount; a
  // failed refetch is deliberately retriable on the next entry.
  const attempted = useRef<Set<TourId>>(new Set())
  // Numbers every optimistic write. Only the newest may apply a server
  // response or roll the cache back, so a slow earlier failure cannot undo a
  // newer transition.
  const seq = useRef(0)
  // Mutations issued but not yet settled. While one is in flight the cache is
  // optimistic, so a rollback must target the last server-confirmed document.
  const pending = useRef(0)
  const rollbackBase = useRef<OnboardingDoc | null>(null)
  // The key whose settlement callbacks are still relevant. A write that lands
  // after the user changed must not touch the new user's bookkeeping.
  const keyRef = useRef(key)

  const query = useQuery({
    queryKey: key,
    queryFn: getOnboarding,
    staleTime: Infinity,
    retry: 1,
    // One immediate retry absorbs a transient blip without delaying the
    // "unavailable" state behind the default 1s exponential backoff.
    retryDelay: 0,
    refetchOnMount: 'always',
    // A focus refetch must not clobber optimistic step writes (or land while a
    // tour is running and reset its progress); it only syncs an idle document.
    // `'always'` is required because staleTime is Infinity: a plain `true`
    // still asks isStale() and would never fire.
    refetchOnWindowFocus: () =>
      activeRef.current === null && pending.current === 0 ? 'always' : false,
  })

  // Per-user state is not shared: reset the tour and the write bookkeeping when
  // the signed-in user changes (Task 11 also remounts with key={userID}).
  // Layout effect so the old user's tour is never painted for the new one.
  useLayoutEffect(() => {
    keyRef.current = key
    const hadActive = activeRef.current !== null
    activeRef.current = null
    attempted.current = new Set()
    pending.current = 0
    rollbackBase.current = null
    if (hadActive) setActive(null)
  }, [key])

  const { mutateAsync } = useMutation({
    mutationFn: patchOnboarding,
    // TanStack Query runs same-scope mutations one at a time, so step writes
    // reach the server in the order they were issued.
    scope: { id: 'onboarding' },
    // Terminal writes (skip/complete) are worth surviving a transient blip.
    retry: 2,
    retryDelay: 0,
  })

  const doc = query.data
  const { refetch } = query
  const ready = doc !== undefined
  // A failed refetch after a successful load keeps the last document; only a
  // failure with no data at all makes progress unavailable.
  const unavailable = query.isError && doc === undefined
  // Read at render/call time: this is a dev escape hatch, not reactive state.
  // There is no storage subscription, so a change applies on the next render
  // (or the next explicit tryAutoStart call).
  const disabled = onboardingDisabled()

  const status = useCallback(
    (id: TourId): TourViewStatus => doc?.tours?.[id]?.status ?? 'unseen',
    [doc],
  )

  const setActiveTour = useCallback((next: ActiveTour | null) => {
    activeRef.current = next
    setActive(next)
  }, [])

  /**
   * Applies the change to the cached document immediately so the UI never
   * waits on the network, then persists it. Failures roll back to the last
   * server-confirmed document (or re-read it when there is none).
   */
  const record = useCallback((patch: OnboardingPatch) => {
    const prev = qc.getQueryData<OnboardingDoc>(key)
    if (pending.current === 0) rollbackBase.current = prev ?? null
    pending.current += 1
    const mine = ++seq.current

    qc.setQueryData<OnboardingDoc>(key, current => (current ? mergeDoc(current, patch) : current))

    // mutateAsync (not mutate) is required for per-call settlement handling:
    // a MutationObserver keeps only the latest call's callbacks, so concurrent
    // mutate() calls would silently drop every earlier response.
    void mutateAsync(patch).then(
      serverDoc => {
        if (keyRef.current !== key) return
        pending.current -= 1
        // A server response is truth, even when a newer optimistic write is
        // already in the cache; it must not overwrite that newer write, but it
        // does become the rollback target for anything queued behind it.
        if (seq.current === mine) qc.setQueryData(key, serverDoc)
        rollbackBase.current = serverDoc
        if (pending.current === 0) rollbackBase.current = null
      },
      () => {
        if (keyRef.current !== key) return
        pending.current -= 1
        if (seq.current === mine) {
          const base = rollbackBase.current
          if (base) qc.setQueryData(key, base)
          else void qc.invalidateQueries({ queryKey: key })
        }
        if (pending.current === 0) rollbackBase.current = null
      },
    )
  }, [key, mutateAsync, qc])

  const start = useCallback((id: TourId, opts?: StartTourOptions) => {
    // A tour is already running (possibly started earlier in this same tick).
    if (activeRef.current !== null) return
    // Deep links and auto-start wait for progress to load instead of starting
    // at the wrong step. Read the cache, not the render closure: tryAutoStart
    // refetches and starts within the same async turn.
    const cached = qc.getQueryData<OnboardingDoc>(key)
    if (!cached) return
    const tour = findTour(id)
    if (!tour || tour.steps.length === 0) return

    attempted.current.add(id)

    const stored = cached.tours?.[id]
    const resumable = !opts?.force && isResumable(stored, tour.steps.length)

    let requested = 0
    if (!opts?.force) {
      if (opts?.at !== undefined) {
        if (Number.isFinite(opts.at)) requested = opts.at
      } else if (resumable) {
        // `resumable` aliases the predicate, so TS does not narrow `stored`
        // through it; the predicate guarantees a numeric step here.
        requested = (stored as TourProgress).step as number
      }
    }
    const index = Math.min(Math.max(Math.trunc(requested), 0), tour.steps.length - 1)
    setActiveTour({ id, index })

    // Opening a tour is "seen" even if it is closed immediately. An existing
    // entry (including a completed or skipped one) is never downgraded.
    if (!stored) record({ tour: id, status: 'seen', step: index })
  }, [key, qc, record, setActiveTour])

  const tryAutoStart = useCallback(async (id: TourId): Promise<boolean> => {
    // Started once this mount already.
    if (attempted.current.has(id)) return false
    // Cheap synchronous gates before the network: never waste a GET when a
    // tour is running or an optimistic write is in flight. A refetch here
    // would land the pre-write server document in the cache and clobber the
    // write (the same window the focus gate closes).
    if (activeRef.current !== null || pending.current > 0) return false
    if (onboardingDisabled()) return false

    // The cache may hold an "unseen" left over from another tab (or be older
    // than a durable skip/complete) because staleTime keeps it fresh forever.
    // Auto-start must therefore re-read the server before writing anything.
    // `cancelRefetch: false` lets concurrent calls share one in-flight GET.
    const { data, error } = await refetch({ cancelRefetch: false })

    // The world can change during the await; re-check before starting.
    if (activeRef.current !== null || pending.current > 0) return false
    // A failed refetch still carries the previous data; it cannot confirm the
    // server state, so auto-start stays off rather than trusting the cache.
    if (error || !data) return false

    // Tours are for everyone, including accounts that predate the onboarding
    // release: the legacy flag no longer suppresses auto-start.
    const tour = findTour(id)
    if (!tour) return false
    // Unseen tours start; a "seen" tour with a mid-way step resumes. Completed,
    // skipped, and seen-at-0 tours never auto-start.
    const progress = data.tours?.[id]
    const state = progress?.status ?? 'unseen'
    if (state !== 'unseen' && !isResumable(progress, tour.steps.length)) return false

    // start() claims activeRef synchronously. Two concurrent tryAutoStart calls
    // cannot both start: whichever refetch resolves second sees activeRef set
    // here and returns false at the check above.
    start(id)
    // Refs are not narrowed by control-flow guards above: TS keeps the earlier
    // `null` narrowing and would reject `.id` on a ref typed `ActiveTour | null`.
    return (activeRef.current as ActiveTour | null)?.id === id
  }, [refetch, start])

  const retry = useCallback(() => {
    void refetch()
  }, [refetch])

  const next = useCallback(() => {
    const current = activeRef.current
    if (!current) return
    const tour = findTour(current.id)
    if (!tour) {
      setActiveTour(null)
      return
    }
    if (current.index >= tour.steps.length - 1) {
      record({ tour: current.id, status: 'completed', step: tour.steps.length })
      setActiveTour(null)
      return
    }
    const index = current.index + 1
    setActiveTour({ id: current.id, index })
    record({ tour: current.id, step: index })
  }, [record, setActiveTour])

  const back = useCallback(() => {
    const current = activeRef.current
    if (!current || current.index === 0) return
    const index = current.index - 1
    setActiveTour({ id: current.id, index })
    record({ tour: current.id, step: index })
  }, [record, setActiveTour])

  const skip = useCallback(() => {
    const current = activeRef.current
    if (!current) return
    const stored = qc.getQueryData<OnboardingDoc>(key)?.tours?.[current.id]
    // Replaying a finished tour and closing it must not rewrite "completed".
    if (stored?.status === 'completed') {
      setActiveTour(null)
      return
    }
    record({ tour: current.id, status: 'skipped', step: current.index })
    setActiveTour(null)
  }, [key, qc, record, setActiveTour])

  const complete = useCallback(() => {
    const current = activeRef.current
    if (!current) return
    record({ tour: current.id, status: 'completed', step: current.index + 1 })
    setActiveTour(null)
  }, [record, setActiveTour])

  const dismissChecklist = useCallback(() => {
    // No document yet: a racing initial GET would just mask the write, and the
    // checklist is not visible before the document loads anyway.
    if (!qc.getQueryData<OnboardingDoc>(key)) return
    record({ checklist_dismissed: true })
  }, [key, qc, record])

  const canAutoStart = useCallback(
    (id: TourId): boolean => {
      if (!ready || unavailable || disabled) return false
      if (!doc) return false
      // The state closure is stale within a single commit; the ref is not.
      if (activeRef.current !== null) return false
      const tour = findTour(id)
      if (!tour) return false
      if (attempted.current.has(id)) return false
      const progress = doc.tours?.[id]
      const state = progress?.status ?? 'unseen'
      // Resume is an auto-start too: a "seen" tour with a mid-way step picks up
      // where the user left it (tryAutoStart re-checks against the server).
      return state === 'unseen' || isResumable(progress, tour.steps.length)
    },
    [disabled, doc, ready, unavailable],
  )

  const value = useMemo<ToursContextValue>(
    () => ({
      ready,
      unavailable,
      doc,
      active,
      status,
      canAutoStart,
      tryAutoStart,
      retry,
      start,
      next,
      back,
      skip,
      complete,
      dismissChecklist,
    }),
    [ready, unavailable, doc, active, status, canAutoStart, tryAutoStart, retry, start, next, back, skip, complete, dismissChecklist],
  )

  return <ToursContext.Provider value={value}>{children}</ToursContext.Provider>
}
