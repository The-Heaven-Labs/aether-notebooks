export type Side = 'top' | 'bottom' | 'left' | 'right'

export interface Rect {
  top: number
  left: number
  width: number
  height: number
}
export interface Size {
  width: number
  height: number
}
export interface PlacementInput {
  anchor: Rect
  popover: Size
  viewport: Size
  preferred?: 'auto' | Side
  gap?: number
  margin?: number
}
export interface Placement {
  side: Side
  top: number
  left: number
}

const ORDER: readonly Side[] = ['bottom', 'right', 'top', 'left']
const opposite = (s: Side): Side =>
  s === 'top' ? 'bottom' : s === 'bottom' ? 'top' : s === 'left' ? 'right' : 'left'

function fits(side: Side, a: Rect, p: Size, v: Size, gap: number, margin: number): boolean {
  switch (side) {
    case 'bottom':
      return a.top + a.height + gap + p.height <= v.height - margin
    case 'top':
      return a.top - gap - p.height >= margin
    case 'right':
      return a.left + a.width + gap + p.width <= v.width - margin
    case 'left':
      return a.left - gap - p.width >= margin
    default: {
      const _exhaustive: never = side
      return _exhaustive
    }
  }
}

/** Room left on the anchor's primary axis for `side`, before any overlap. */
function primarySpace(side: Side, a: Rect, v: Size, margin: number): number {
  switch (side) {
    case 'bottom':
      return v.height - margin - (a.top + a.height)
    case 'top':
      return a.top - margin
    case 'right':
      return v.width - margin - (a.left + a.width)
    case 'left':
      return a.left - margin
    default: {
      const _exhaustive: never = side
      return _exhaustive
    }
  }
}

/**
 * Chooses a side and a clamped position for the tour popover.
 *
 * `anchor` is a viewport-space rect (`getBoundingClientRect`) and the result
 * is meant to be applied to a `position: fixed` element. `gap` and `margin`
 * both default to 12px. Pure: no DOM, no timers, so every branch is
 * unit-testable.
 *
 * Side resolution: the preferred side, then its opposite, then the first
 * side in `bottom, right, top, left` that fits. When nothing fits, the side
 * with the most primary-axis space wins (ties keep the earlier side). In
 * that last case `side` is only the preferred orientation, not a guarantee —
 * a popover larger than the viewport may overlap the anchor.
 */
export function computePlacement(input: PlacementInput): Placement {
  const gap = input.gap ?? 12
  const margin = input.margin ?? 12
  const { anchor: a, popover: p, viewport: v } = input
  const preferred = input.preferred && input.preferred !== 'auto' ? input.preferred : undefined

  let side: Side | undefined
  if (preferred && fits(preferred, a, p, v, gap, margin)) side = preferred
  else if (preferred && fits(opposite(preferred), a, p, v, gap, margin)) side = opposite(preferred)
  else side = ORDER.find(s => fits(s, a, p, v, gap, margin))

  if (!side) {
    side = ORDER.reduce(
      (best, s) => (primarySpace(s, a, v, margin) > primarySpace(best, a, v, margin) ? s : best),
      ORDER[0],
    )
  }

  let left: number
  let top: number
  switch (side) {
    case 'bottom':
      top = a.top + a.height + gap
      left = a.left + a.width / 2 - p.width / 2
      break
    case 'top':
      top = a.top - gap - p.height
      left = a.left + a.width / 2 - p.width / 2
      break
    case 'right':
      left = a.left + a.width + gap
      top = a.top + a.height / 2 - p.height / 2
      break
    case 'left':
      left = a.left - gap - p.width
      top = a.top + a.height / 2 - p.height / 2
      break
  }

  const maxLeft = Math.max(margin, v.width - p.width - margin)
  const maxTop = Math.max(margin, v.height - p.height - margin)
  return {
    side,
    left: Math.min(Math.max(left, margin), maxLeft),
    top: Math.min(Math.max(top, margin), maxTop),
  }
}
