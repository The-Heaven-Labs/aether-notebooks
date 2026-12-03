import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Compass } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api } from '../api/client'
import { useMediaQuery } from '../hooks/useMediaQuery'
import type { Agent } from '../types/agent'
import {
  requestTourReplay,
  startsInPlace,
  tourReplayHint,
  tourReplayPath,
} from './replay'
import { TOURS } from './tours'
import { useTours, type TourViewStatus } from './TourProvider'
import { useStarterNotebook } from './useStarterNotebook'
import { useStarterDashboard } from './useStarterDashboard'

const STATUS_LABEL: Record<TourViewStatus, string> = {
  completed: 'Done',
  skipped: 'Skipped',
  seen: 'In progress',
  unseen: 'Not started',
}

interface GuidesMenuProps {
  /** Opens the keyboard-shortcuts help. The row hides when no caller wires it. */
  onShowShortcuts?: () => void
}

/**
 * The permanent door to onboarding: every tour with its status, a replay
 * action, the sample notebook, and the shortcut sheet. Rendered in the top bar
 * outside the provider in tests, so `useTours` has a stable disabled fallback.
 */
export function GuidesMenu({ onShowShortcuts }: GuidesMenuProps) {
  const { start, status, unavailable, ready, active, retry, doc } = useTours()
  const { open: openSample, pending, error: sampleError } = useStarterNotebook()
  const { open: openDashboard, pending: dashboardPending, error: dashboardError } = useStarterDashboard()
  const [open, setOpen] = useState(false)
  const isNarrow = useMediaQuery(768)
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  // Only ask for agents when a tour actually needs one: most orgs have no
  // requiresAgents tour at all, and the menu must not fetch for them.
  const needsAgents = TOURS.some(tour => tour.requiresAgents)
  const { data: agents } = useQuery<Agent[]>({
    queryKey: ['agents'],
    queryFn: () => api.get<Agent[]>('/api/v1/agents'),
    enabled: needsAgents,
    // The list changes rarely and the menu is a read-only surface; a minute
    // keeps repeat opens cheap. Query errors leave `agents` undefined, which
    // fails open: a row is only blocked by a confirmed empty list.
    staleTime: 60_000,
  })
  // Undefined (loading, error, or no query) is not "none": only a loaded empty
  // list blocks the row, so a slow or failed fetch never disables a tour.
  const noAgents = agents !== undefined && agents.length === 0

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  /**
   * Replay a tour where it lives. A page-anchored tour starts in place when
   * the user is already on its page; otherwise the intent is recorded and the
   * destination's `useTourAutoStart` starts it once its data is ready. Tours
   * anchored inside a panel (Permissions, agent panel) only record the intent:
   * the panel must be opened by the user, so a start here would show centered
   * cards behind a scrim.
   */
  const replay = useCallback((tourId: (typeof TOURS)[number]['id']) => {
    const target = tourReplayPath(tourId, doc)
    if (target === pathname && startsInPlace(tourId, target)) {
      close(true)
      // A mid-way "seen" tour resumes; finished ones restart from step 1.
      start(tourId, status(tourId) === 'seen' ? undefined : { force: true })
      return
    }
    // The Dashboards tour runs on a functional sample dashboard (metric, bar,
    // and line widgets over the demo data). Open/create it so replay never
    // lands on an empty or unrelated dashboard.
    if (tourId === 'dashboards') {
      requestTourReplay(tourId)
      close(true)
      void openDashboard()
      return
    }
    // A legacy org may have no recorded starter notebook, so the Notebook tour
    // has nowhere to land. The sample-open helper creates or reopens it, then
    // navigates; the pending replay starts the tour on the notebook page.
    if (tourId === 'notebook' && !doc?.starter_notebook_id) {
      requestTourReplay(tourId)
      close(true)
      void openSample()
      return
    }
    requestTourReplay(tourId)
    close(true)
    if (target) navigate(target)
  }, [close, doc, navigate, openDashboard, openSample, pathname, start, status])

  // A tour can start from elsewhere (auto-start, deep link) while the panel is
  // open. Closing on `active` avoids two surfaces competing for Escape. The
  // close runs in a frame callback so this stays an external-DOM sync rather
  // than a render-cascading setState (same pattern as TourOverlay's entrance).
  useEffect(() => {
    if (!active) return
    const frame = requestAnimationFrame(() => setOpen(false))
    return () => cancelAnimationFrame(frame)
  }, [active])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(true)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, close])

  // Focus the first row on open. Rows stay focusable even when aria-disabled,
  // so this never strands focus on the trigger; an empty panel falls back to it.
  useEffect(() => {
    if (!open) return
    const first = panelRef.current?.querySelector<HTMLElement>('button')
    if (first) first.focus()
    else triggerRef.current?.focus()
  }, [open])

  return (
    <div ref={rootRef} style={styles.wrap}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-label="Guides"
        aria-controls="guides-menu"
        aria-expanded={open}
        title="Guides"
        style={styles.trigger}
      >
        <Compass size={14} aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={panelRef}
          id="guides-menu"
          role="group"
          aria-label="Guides"
          style={isNarrow ? styles.panelNarrow : styles.panel}
        >
          {unavailable ? (
            <>
              <div style={styles.notice}>Guides are unavailable right now.</div>
              <button
                type="button"
                onClick={() => retry()}
                className="guides-menu-item"
                style={{ ...styles.item, ...styles.secondaryItem }}
              >
                <span style={styles.itemLabel}>Try again</span>
              </button>
            </>
          ) : !ready ? (
            <div style={styles.notice}>Loading guides…</div>
          ) : (
            TOURS.map(tour => {
              const state = status(tour.id)
              const blocked = Boolean(tour.requiresAgents) && noAgents
              const label = blocked ? 'Needs an agent' : STATUS_LABEL[state]
              const hint = tourReplayHint(tour.id)
              return (
                <button
                  key={tour.id}
                  type="button"
                  aria-disabled={blocked ? 'true' : undefined}
                  title={hint ?? undefined}
                  onClick={() => {
                    // aria-disabled does not block activation on its own.
                    if (blocked) return
                    replay(tour.id)
                  }}
                  className="guides-menu-item"
                  style={{ ...styles.item, ...(blocked ? styles.itemDisabled : null) }}
                >
                  <span style={styles.labelGroup}>
                    <span style={styles.itemLabel}>{tour.label}</span>
                    {hint && <span style={styles.hint}>{hint}</span>}
                  </span>
                  <span
                    style={{
                      ...styles.state,
                      color: blocked || state === 'unseen'
                        ? 'var(--text-muted)'
                        : 'var(--accent)',
                    }}
                  >
                    {label}
                  </span>
                </button>
              )
            })
          )}
          <div role="separator" style={styles.separator} />
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              // Navigation supersedes focus; do not bounce it back to the bar.
              close()
              void openSample()
            }}
            className="guides-menu-item"
            style={{ ...styles.item, ...styles.secondaryItem, ...(pending ? styles.itemDisabled : null) }}
          >
            <span style={styles.itemLabel}>Open the sample notebook</span>
          </button>
          {sampleError && (
            <div role="status" style={styles.status}>{sampleError}</div>
          )}
          <button
            type="button"
            disabled={dashboardPending}
            onClick={() => {
              close()
              void openDashboard()
            }}
            className="guides-menu-item"
            style={{ ...styles.item, ...styles.secondaryItem, ...(dashboardPending ? styles.itemDisabled : null) }}
          >
            <span style={styles.itemLabel}>Open the sample dashboard</span>
          </button>
          {dashboardError && (
            <div role="status" style={styles.status}>{dashboardError}</div>
          )}
          {onShowShortcuts && (
            <button
              type="button"
              onClick={() => {
                close(true)
                onShowShortcuts()
              }}
              className="guides-menu-item"
              style={{ ...styles.item, ...styles.secondaryItem }}
            >
              <span style={styles.itemLabel}>Keyboard shortcuts</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

const styles: Record<string, React.CSSProperties> = {
  wrap: { position: 'relative', display: 'flex', alignItems: 'center' },
  trigger: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'none',
    border: '1px solid var(--nav-border)',
    borderRadius: 4,
    padding: '5px 7px',
    cursor: 'pointer',
    color: 'var(--nav-text-muted)',
  },
  // Right-aligned to the trigger on desktop. 1600 is the top-bar dropdown tier
  // (the profile menu uses it); the bar itself sits at 1550.
  panel: {
    position: 'absolute',
    top: 'calc(100% + 6px)',
    right: 0,
    width: 260,
    zIndex: 1600,
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    boxShadow: 'var(--shadow-lg)',
    padding: 6,
  },
  // A 260px panel anchored to a 28px trigger runs off a phone's left edge, so
  // below 768px it docks under the fixed top bar instead.
  panelNarrow: {
    position: 'fixed',
    top: 52,
    left: 12,
    right: 12,
    width: 'auto',
    zIndex: 1600,
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    boxShadow: 'var(--shadow-lg)',
    padding: 6,
  },
  notice: {
    padding: '6px 10px',
    fontSize: 12,
    color: 'var(--text-muted)',
  },
  status: {
    padding: '0 10px 6px',
    fontSize: 11,
    color: 'var(--text-muted)',
  },
  item: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    width: '100%',
    padding: '7px 10px',
    border: 'none',
    borderRadius: 4,
    cursor: 'pointer',
    textAlign: 'left',
    color: 'var(--text-primary)',
    fontSize: 13,
  },
  secondaryItem: { color: 'var(--text-secondary)' },
  itemDisabled: { opacity: 0.5, cursor: 'default' },
  itemLabel: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  labelGroup: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 },
  hint: {
    fontSize: 11,
    color: 'var(--text-muted)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  state: {
    flexShrink: 0,
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    textTransform: 'uppercase',
    letterSpacing: '0.06em',
  },
  separator: { height: 1, background: 'var(--border-light)', margin: '6px 4px' },
}
