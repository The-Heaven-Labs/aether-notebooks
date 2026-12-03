import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { computePlacement, type Rect, type Size } from './computePlacement'
import { useTourEvent } from './events'
import type { TourDefinition, TourEventName } from './types'

interface Props {
  tour: TourDefinition
  index: number
  onNext: () => void
  onBack: () => void
  onSkip: () => void
}

const POPOVER_WIDTH = 340
/** Placement needs a size before the first paint; jsdom reports offsetHeight 0. */
const ESTIMATED_HEIGHT = 190
const MOBILE_BREAKPOINT = 768
/** The reticle's breathing room around the anchored element. */
const CUTOUT_PADDING = 6

const MOTION = 'top 0.15s ease, left 0.15s ease, width 0.15s ease, height 0.15s ease'
const POPOVER_MOTION = 'opacity 0.15s ease, transform 0.15s ease'

const WAITING_LABEL: Record<TourEventName, string> = {
  'cell.run': 'WAITING FOR RUN',
  'cell.added': 'WAITING FOR A CELL',
  'cell.view.changed': 'WAITING FOR CHART',
  'session.created': 'WAITING FOR A SESSION',
  'slash.opened': 'WAITING FOR COMMAND',
}

interface AnchorHit {
  el: HTMLElement
  rect: Rect
}

interface MeasuredAnchor {
  rect: Rect
  /** The resolved control can be activated ("Do it for me"). */
  actionable: boolean
}

/**
 * Resolves an anchor to the first matching element that actually occupies
 * space. The same element drives measurement, the cutout and the click action,
 * so a hidden duplicate cannot split them.
 */
function resolveAnchor(anchor: string | undefined): AnchorHit | null {
  if (!anchor) return null
  const nodes = document.querySelectorAll<HTMLElement>(`[data-tour="${anchor}"]`)
  for (const el of nodes) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      return { el, rect: { top: r.top, left: r.left, width: r.width, height: r.height } }
    }
  }
  return null
}

function isDisabled(el: HTMLElement): boolean {
  return el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true'
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height
}

function sameMeasured(a: MeasuredAnchor | null, b: MeasuredAnchor | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.actionable === b.actionable && sameRect(a.rect, b.rect)
}

/** One measurement pass over the current anchor. */
function readMeasuredAnchor(anchor: string | undefined): MeasuredAnchor | null {
  const hit = resolveAnchor(anchor)
  return hit ? { rect: hit.rect, actionable: !isDisabled(hit.el) } : null
}

/**
 * The tour surface: a four-rectangle scrim around a real cutout (the anchored
 * control stays clickable), the instrument reticle, and the popover.
 *
 * The whole portal is `pointer-events: none` — scrims included — so wheel and
 * touch scrolling pass through to the page's own scroll container. Outside
 * pointer interaction is blocked by a document-level capture guard instead:
 * a click outside the cutout and the popover is swallowed before it reaches
 * the page, while the cutout stays live.
 */
export function TourOverlay({ tour, index, onNext, onBack, onSkip }: Props) {
  const step = tour.steps[index]
  const anchor = step?.anchor
  const isMobile = useMediaQuery(MOBILE_BREAKPOINT)

  const [measured, setMeasured] = useState<MeasuredAnchor | null>(null)
  // Mirrors `measured` so repeated scroll/resize frames can skip a no-op set.
  const measuredRef = useRef<MeasuredAnchor | null>(null)
  const rect = measured?.rect ?? null
  // A boolean, not the rect: observers that only need "an element exists" must
  // re-arm exactly once, not on every scroll-driven rect change.
  const hasMeasure = measured !== null

  const [size, setSize] = useState<Size>({ width: POPOVER_WIDTH, height: ESTIMATED_HEIGHT })
  // Anchorless cards are centered from this, so a resize must re-render them.
  const [viewport, setViewport] = useState<Size>(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }))
  // The index whose entrance animation has settled. A step change makes this
  // false for one frame, then fades/translates the popover into place.
  const [settledFor, setSettledFor] = useState<number | null>(null)
  const settled = settledFor === index

  const popoverRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  // The live cutout, read by the document capture guard. A ref keeps the
  // listeners stable across step and scroll changes.
  const cutRef = useRef<Rect | null>(null)
  // Set just before the tour clicks an anchored control itself ("Do it for
  // me"): that synthetic click has no pointer coordinates, so the cutout
  // test would reject it.
  const allowClickRef = useRef(false)
  // The step whose event has already advanced the tour. Two identical events
  // in one tick (run clicked, run completed) must not skip a step.
  const advancedFor = useRef<string | null>(null)
  // The live step anchor, for callbacks that outlive one render (resize,
  // scroll, ResizeObserver).
  const anchorRef = useRef(anchor)
  const allowAnchorClickRef = useRef(step?.allowAnchorClick !== false)
  const frameRef = useRef(0)
  const titleId = useId()
  const bodyId = useId()

  useEffect(() => {
    anchorRef.current = anchor
    allowAnchorClickRef.current = step?.allowAnchorClick !== false
  }, [anchor, step])

  // Every measurement path shares one rAF slot. Reading the anchor from the
  // ref keeps a queued frame pointed at the current step; the viewport is
  // refreshed here too so one frame covers both.
  const measureNow = useCallback(() => {
    const width = window.innerWidth
    const height = window.innerHeight
    setViewport(prev =>
      prev.width === width && prev.height === height ? prev : { width, height },
    )
    const next = readMeasuredAnchor(anchorRef.current)
    if (sameMeasured(measuredRef.current, next)) return
    measuredRef.current = next
    setMeasured(next)
  }, [])

  const scheduleMeasure = useCallback(() => {
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      measureNow()
    })
  }, [measureNow])

  useEffect(() => () => {
    if (frameRef.current) cancelAnimationFrame(frameRef.current)
  }, [])

  // Popover entrance: opacity + a 4px lift, never a position animation.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setSettledFor(index))
    return () => cancelAnimationFrame(frame)
  }, [tour.id, index])

  // Scroll the anchor into view once per step, then measure. `scrollIntoView`
  // walks the anchor's actual scrollable ancestor, so it works on mobile too
  // (where the scroller is often an inner `main`, not the window). A second
  // rAF measure catches a smooth-scroll ancestor without ever scrolling again.
  // The measurement closure lives inside the effect so this stays a pure
  // external-DOM sync (the compiler's set-state-in-effect heuristic).
  useLayoutEffect(() => {
    if (anchor) {
      const hit = resolveAnchor(anchor)
      hit?.el.scrollIntoView?.({ block: 'center', inline: 'nearest' })
    }
    const measure = () => {
      const next = readMeasuredAnchor(anchor)
      if (sameMeasured(measuredRef.current, next)) return
      measuredRef.current = next
      setMeasured(next)
    }
    measure()
    const frame = requestAnimationFrame(measure)
    // Late layout (fonts, a session header appearing, smooth scrolling) can
    // move or resize the anchor after the first paint. Settle it once more
    // without scrolling; the ResizeObserver only sees size changes.
    const settleSoon = setTimeout(measure, 200)
    const settleLate = setTimeout(measure, 700)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(settleSoon)
      clearTimeout(settleLate)
    }
  }, [index, anchor])

  // Re-measure on viewport changes, at most once per frame. Deliberately does
  // not scroll: only the step change may move the page under the user.
  useEffect(() => {
    const onViewportChange = () => scheduleMeasure()
    window.addEventListener('resize', onViewportChange)
    if (anchor) window.addEventListener('scroll', onViewportChange, true)
    return () => {
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [anchor, scheduleMeasure])

  // Content can settle after mount without a resize or scroll (a markdown cell
  // finishing layout, for example), so watch the anchor's own box. Re-resolving
  // on each pass picks up a replaced element; a detached old node is harmless.
  // `hasMeasure` re-arms this once an anchor resolved late: on a cold load the
  // element does not exist when the overlay mounts, so the first pass bails and
  // the cutout would otherwise keep the size it had the moment it appeared.
  useEffect(() => {
    if (!anchor || !hasMeasure || typeof ResizeObserver === 'undefined') return
    const hit = resolveAnchor(anchor)
    if (!hit) return
    const observer = new ResizeObserver(() => scheduleMeasure())
    observer.observe(hit.el)
    return () => observer.disconnect()
  }, [anchor, index, hasMeasure, scheduleMeasure])

  // A cold load can start the tour before the page has rendered the step's
  // anchor (the deep link opens the overlay as soon as progress loads), and the
  // ResizeObserver above only attaches to an element that already exists. While
  // nothing has resolved, watch the document for the anchor appearing and
  // measure through the shared path as soon as it does. A resolved rect in the
  // deps disconnects the watcher, so it never runs once the cutout is live.
  useEffect(() => {
    if (!anchor || hasMeasure) return
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      if (!resolveAnchor(anchor)) return
      observer.disconnect()
      scheduleMeasure()
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true })
    return () => observer.disconnect()
  }, [anchor, index, hasMeasure, scheduleMeasure])

  // Hover-only controls (the cell toolbar, the add-cell bar) are invisible
  // until the pointer nears them, so a spotlighted one would read as an empty
  // hole. Mark the resolved anchor so theme.css can reveal its container. The
  // marker follows the step and is removed on step change and unmount.
  useEffect(() => {
    const hit = resolveAnchor(anchor)
    if (!hit) return
    hit.el.dataset.tourActive = ''
    return () => { delete hit.el.dataset.tourActive }
  }, [anchor, index, hasMeasure])

  // Placement needs the real popover height, which depends on the copy (and on
  // the viewport width once docked).
  useLayoutEffect(() => {
    const el = popoverRef.current
    if (!el) return
    const height = el.offsetHeight || ESTIMATED_HEIGHT
    setSize(prev => (prev.height === height ? prev : { width: POPOVER_WIDTH, height }))
  }, [index, step?.title, step?.body, viewport])

  // Keep the guard's cutout current without re-registering its listeners.
  const cutPadding = step?.padding ?? CUTOUT_PADDING
  useLayoutEffect(() => {
    const r = measured?.rect
    cutRef.current = r
      ? {
          top: r.top - cutPadding,
          left: r.left - cutPadding,
          width: r.width + cutPadding * 2,
          height: r.height + cutPadding * 2,
        }
      : null
  }, [measured, cutPadding])

  // Focus enters the popover, Tab stays inside, and focus returns to the
  // invoking element when the overlay unmounts.
  useFocusTrap(popoverRef, true)

  // A step change can unmount the focused control (e.g. "Do it for me"), which
  // drops focus to <body>. Return it to the popover — but never steal focus
  // from a page control the user clicked through the cutout.
  useEffect(() => {
    const active = document.activeElement
    if (!active || active === document.body || !document.body.contains(active)) {
      popoverRef.current?.focus()
    }
  }, [index])

  // Menus close on document-level mousedown, and the page stays interactive
  // wherever the scrim does not paint. The scrim is pointer-transparent (so
  // wheel/touch scroll normally), which leaves a capture guard as the only
  // thing standing between an outside click and the page under the scrim.
  // Capture at document runs before any page listener, so preventDefault +
  // stopPropagation there cancels the click everywhere else; the popover and
  // the cutout are the two places a click may continue.
  useEffect(() => {
    const guard = (e: MouseEvent) => {
      if (allowClickRef.current) {
        allowClickRef.current = false
        return
      }
      const target = e.target
      if (target instanceof Node && popoverRef.current?.contains(target)) return
      const cut = cutRef.current
      if (cut && allowAnchorClickRef.current) {
        const { clientX: x, clientY: y } = e
        if (x >= cut.left && x <= cut.left + cut.width && y >= cut.top && y <= cut.top + cut.height) {
          return
        }
      }
      e.preventDefault()
      e.stopPropagation()
    }
    const types = ['mousedown', 'click'] as const
    for (const type of types) document.addEventListener(type, guard, true)
    return () => {
      for (const type of types) document.removeEventListener(type, guard, true)
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Typing belongs to the field, not the tour — including Escape, so an
      // inline editor can be dismissed without ending the tour. Skip remains
      // reachable through the button.
      const target = e.target instanceof Element ? e.target : null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (e.key === 'Escape') {
        e.preventDefault()
        onSkip()
        return
      }
      if (e.repeat) return
      if (e.key === 'Enter') {
        // Enter on the focused container acts as the primary button; buttons
        // inside keep their native Enter activation.
        if (target === popoverRef.current) {
          e.preventDefault()
          onNext()
        }
        return
      }
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
      // Arrows belong to the tour only while focus is in the popover; the page
      // stays usable through the cutout.
      if (!target || !popoverRef.current?.contains(target)) return
      e.preventDefault()
      if (e.key === 'ArrowRight') onNext()
      else onBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onNext, onBack, onSkip])

  // The hook stores the latest handler, so this always sees the current step.
  useTourEvent(event => {
    if (!step?.advanceOn || event !== step.advanceOn) return
    const key = `${tour.id}:${index}`
    if (advancedFor.current === key) return
    advancedFor.current = key
    onNext()
  })

  // A visit is one step at one index: going Back must make the step's event
  // live again. The dedupe above still covers two events in the same tick
  // because this effect runs after the step-change render.
  useEffect(() => {
    advancedFor.current = null
  }, [tour.id, index])

  if (!step) return null

  const waitingLabel = step.advanceOn ? WAITING_LABEL[step.advanceOn] : null
  const waiting = waitingLabel !== null
  const padding = step.padding ?? CUTOUT_PADDING
  const cut = rect
    ? {
        top: rect.top - padding,
        left: rect.left - padding,
        width: rect.width + padding * 2,
        height: rect.height + padding * 2,
      }
    : null

  // Mobile docks to the bottom and skips placement; the spotlight stays.
  const placement =
    isMobile || !cut
      ? null
      : computePlacement({
          anchor: cut,
          popover: size,
          viewport,
          preferred: step.placement ?? 'auto',
        })

  const baseStyle: CSSProperties = {
    position: 'fixed',
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    boxShadow: 'var(--shadow-lg)',
    padding: 16,
    outline: 'none',
    pointerEvents: 'auto',
    opacity: settled ? 1 : 0,
    transform: settled ? 'none' : 'translateY(4px)',
    transition: POPOVER_MOTION,
  }
  const popoverStyle: CSSProperties = isMobile
    ? {
        ...baseStyle,
        left: 0,
        right: 0,
        bottom: 0,
        width: 'auto',
        // Flush dock: 4px top corners only (explicit longhands survive jsdom's
        // single-value border-radius parser).
        borderTopLeftRadius: 4,
        borderTopRightRadius: 4,
        borderBottomLeftRadius: 0,
        borderBottomRightRadius: 0,
        maxHeight: 'calc(100dvh - 24px)',
        overflowY: 'auto',
        paddingBottom: 'max(16px, env(safe-area-inset-bottom))',
      }
    : {
        ...baseStyle,
        top: placement ? placement.top : Math.max(12, (viewport.height - size.height) / 2),
        left: placement ? placement.left : Math.max(12, (viewport.width - size.width) / 2),
        width: POPOVER_WIDTH,
      }

  const suffix = waitingLabel ?? tour.label.toUpperCase()
  const isLast = index === tour.steps.length - 1
  const progress = ((index + 1) / tour.steps.length) * 100
  // Only opt-in, resolved, enabled controls may be driven by the tour.
  const canDoIt = Boolean(step.clickToAdvance && waiting && cut && anchor && measured?.actionable)

  return createPortal(
    <div
      ref={rootRef}
      className="tour-root"
      style={{ position: 'fixed', inset: 0, zIndex: 3000, pointerEvents: 'none' }}
    >
      {cut ? (
        <>
          <ScrimRect
            style={{ top: 0, left: 0, right: 0, height: Math.max(0, cut.top) }}
          />
          <ScrimRect
            style={{ top: cut.top + cut.height, left: 0, right: 0, bottom: 0 }}
          />
          <ScrimRect
            style={{
              top: cut.top,
              left: 0,
              width: Math.max(0, cut.left),
              height: cut.height,
            }}
          />
          <ScrimRect
            style={{ top: cut.top, left: cut.left + cut.width, right: 0, height: cut.height }}
          />

          {/* The hole itself: a hairline only, so the control below stays live. */}
          <div
            data-tour-cutout
            aria-hidden="true"
            style={{
              position: 'fixed',
              top: cut.top,
              left: cut.left,
              width: cut.width,
              height: cut.height,
              border: '1px solid var(--accent)',
              borderRadius: 4,
              pointerEvents: 'none',
              transition: MOTION,
            }}
          />
          <Reticle top={cut.top} left={cut.left} width={cut.width} height={cut.height} />
        </>
      ) : (
        <div
          className="tour-scrim"
          aria-hidden="true"
          style={{ position: 'fixed', inset: 0, pointerEvents: 'none' }}
        />
      )}

      <div
        ref={popoverRef}
        role="dialog"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        style={popoverStyle}
      >
        <div style={styles.header}>
          <span style={styles.instrument}>
            {String(index + 1).padStart(2, '0')} / {String(tour.steps.length).padStart(2, '0')} ·{' '}
            {suffix}
          </span>
          <button type="button" onClick={onSkip} aria-label="Close tour" style={styles.close}>
            ×
          </button>
        </div>

        <h2 id={titleId} style={styles.title}>
          {step.title}
        </h2>
        <p id={bodyId} style={styles.body}>
          {step.body}
        </p>

        <div aria-hidden="true" style={styles.track}>
          <div
            style={{
              ...styles.trackFill,
              width: `${progress}%`,
              opacity: waiting ? 0.6 : 1,
            }}
          />
        </div>

        <div style={styles.footer}>
          <button type="button" onClick={onSkip} style={styles.textButton}>
            Skip tour
          </button>
          {canDoIt && anchor ? (
            <button
              type="button"
              onClick={() => {
                const hit = resolveAnchor(anchor)
                if (hit && !isDisabled(hit.el)) {
                  allowClickRef.current = true
                  try {
                    hit.el.click()
                  } finally {
                    allowClickRef.current = false
                  }
                }
              }}
              style={styles.textButton}
            >
              Do it for me
            </button>
          ) : null}
          <span style={{ flex: 1 }} />
          {index > 0 ? (
            <button type="button" onClick={onBack} style={styles.secondaryButton}>
              Back
            </button>
          ) : null}
          <button type="button" onClick={onNext} style={styles.primaryButton}>
            {step.primaryLabel ?? (waiting ? 'Skip for now' : isLast ? 'Done' : 'Next')}
          </button>
        </div>
      </div>

      <div aria-live="polite" className="sr-only">
        Step {index + 1} of {tour.steps.length}: {step.title}
      </div>
    </div>,
    document.body,
  )
}

function ScrimRect({ style }: { style: CSSProperties }) {
  return (
    <div
      className="tour-scrim"
      aria-hidden="true"
      style={{ position: 'fixed', pointerEvents: 'none', transition: MOTION, ...style }}
    />
  )
}

/** Four L-shaped corner brackets drawn 2px outside the cutout. */
function Reticle({ top, left, width, height }: Rect) {
  const size = 10
  const offset = 2
  const corners: CSSProperties[] = [
    {
      top: top - offset,
      left: left - offset,
      borderTop: '1.5px solid var(--accent)',
      borderLeft: '1.5px solid var(--accent)',
    },
    {
      top: top - offset,
      left: left + width - size + offset,
      borderTop: '1.5px solid var(--accent)',
      borderRight: '1.5px solid var(--accent)',
    },
    {
      top: top + height - size + offset,
      left: left - offset,
      borderBottom: '1.5px solid var(--accent)',
      borderLeft: '1.5px solid var(--accent)',
    },
    {
      top: top + height - size + offset,
      left: left + width - size + offset,
      borderBottom: '1.5px solid var(--accent)',
      borderRight: '1.5px solid var(--accent)',
    },
  ]
  return (
    <>
      {corners.map((corner, i) => (
        <div
          key={i}
          data-tour-reticle
          aria-hidden="true"
          style={{
            position: 'fixed',
            width: size,
            height: size,
            pointerEvents: 'none',
            transition: MOTION,
            ...corner,
          }}
        />
      ))}
    </>
  )
}

const styles: Record<string, CSSProperties> = {
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  instrument: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    color: 'var(--text-muted)',
  },
  close: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 32,
    height: 32,
    padding: 0,
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    color: 'var(--text-muted)',
    fontSize: 18,
    lineHeight: 1,
  },
  title: {
    fontSize: 17,
    fontWeight: 600,
    letterSpacing: '-0.2px',
    lineHeight: 1.3,
    margin: '10px 0 6px',
    color: 'var(--text-primary)',
  },
  body: {
    fontSize: 13,
    lineHeight: 1.55,
    margin: 0,
    color: 'var(--text-secondary)',
  },
  track: {
    height: 2,
    background: 'var(--border-light)',
    margin: '14px 0 12px',
    borderRadius: 1,
    overflow: 'hidden',
  },
  trackFill: {
    height: 2,
    background: 'var(--accent)',
    borderRadius: 1,
    transition: 'width 0.2s ease',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
  },
  textButton: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    color: 'var(--text-secondary)',
    fontSize: 12,
    padding: '4px 2px',
  },
  secondaryButton: {
    padding: '7px 14px',
    background: 'transparent',
    border: '1px solid var(--border)',
    borderRadius: 4,
    fontSize: 13,
    fontWeight: 600,
    color: 'var(--text-secondary)',
    cursor: 'pointer',
  },
  primaryButton: {
    padding: '7px 16px',
    background: 'var(--button-primary-bg)',
    border: 'none',
    borderRadius: 4,
    fontSize: 13,
    fontWeight: 600,
    color: 'var(--button-primary-text)',
    cursor: 'pointer',
  },
}
