import { describe, expect, it } from 'vitest'
import { computePlacement } from './computePlacement'

const viewport = { width: 1200, height: 800 }
const popover = { width: 340, height: 180 }
const anchor = { top: 300, left: 400, width: 300, height: 120 }

describe('computePlacement', () => {
  describe('preferred side', () => {
    it('places exactly on every requested side when it fits', () => {
      expect(computePlacement({ anchor, popover, viewport, preferred: 'right' })).toEqual({
        side: 'right',
        top: 270,
        left: 712,
      })
      expect(computePlacement({ anchor, popover, viewport, preferred: 'left' })).toEqual({
        side: 'left',
        top: 270,
        left: 48,
      })
      expect(computePlacement({ anchor, popover, viewport, preferred: 'bottom' })).toEqual({
        side: 'bottom',
        top: 432,
        left: 380,
      })
      expect(computePlacement({ anchor, popover, viewport, preferred: 'top' })).toEqual({
        side: 'top',
        top: 108,
        left: 380,
      })
    })

    it('treats auto as no preference', () => {
      expect(computePlacement({ anchor, popover, viewport, preferred: 'auto' })).toEqual(
        computePlacement({ anchor, popover, viewport }),
      )
    })
  })

  describe('opposite side', () => {
    it('flips bottom to top when the preferred one overflows', () => {
      const tall = { top: 300, left: 400, width: 300, height: 520 }
      expect(computePlacement({ anchor: tall, popover, viewport, preferred: 'bottom' }).side).toBe('top')
    })

    it('flips top to bottom', () => {
      const high = { top: 20, left: 400, width: 300, height: 100 }
      expect(computePlacement({ anchor: high, popover, viewport, preferred: 'top' }).side).toBe('bottom')
    })

    it('flips left to right', () => {
      const farLeft = { top: 300, left: 20, width: 100, height: 120 }
      expect(computePlacement({ anchor: farLeft, popover, viewport, preferred: 'left' }).side).toBe('right')
    })

    it('flips right to left', () => {
      const farRight = { top: 300, left: 900, width: 100, height: 120 }
      expect(computePlacement({ anchor: farRight, popover, viewport, preferred: 'right' }).side).toBe('left')
    })
  })

  describe('auto order', () => {
    it('chooses the first fitting side', () => {
      // Narrow viewport + a low, off-centre anchor: bottom, right and left all
      // overflow, so the auto order has to land on top
      // (bottom 972 > 788; right 752 > 688; left -52; top 508).
      const low = { top: 700, left: 300, width: 100, height: 80 }
      expect(computePlacement({ anchor: low, popover, viewport: { width: 700, height: 800 } }).side).toBe('top')
    })

    it('returns bottom when every side fits', () => {
      expect(computePlacement({ anchor, popover, viewport }).side).toBe('bottom')
    })
  })

  describe('no side fits', () => {
    it('falls back to the side with the most primary-axis space', () => {
      // top 138 > right 88 = left 88 > bottom 38.
      const huge = { top: 150, left: 100, width: 1000, height: 600 }
      expect(computePlacement({ anchor: huge, popover, viewport }).side).toBe('top')
    })
  })

  describe('gap and margin', () => {
    it('honours a custom gap', () => {
      expect(computePlacement({ anchor, popover, viewport, preferred: 'bottom', gap: 0 })).toEqual({
        side: 'bottom',
        top: 420,
        left: 380,
      })
    })

    it('honours a custom margin, including zero', () => {
      expect(computePlacement({ anchor, popover, viewport, preferred: 'bottom', margin: 0 })).toEqual({
        side: 'bottom',
        top: 432,
        left: 380,
      })
      // Without a margin the left edge is no longer guarded (0, not 12).
      expect(
        computePlacement({
          anchor: { top: 10, left: 0, width: 20, height: 20 },
          popover,
          viewport,
          preferred: 'bottom',
          margin: 0,
        }),
      ).toEqual({ side: 'bottom', top: 42, left: 0 })
    })
  })

  describe('clamping', () => {
    it('clamps horizontally near the right edge', () => {
      const nearRight = { top: 100, left: 700, width: 80, height: 50 }
      expect(
        computePlacement({
          anchor: nearRight,
          popover: { width: 340, height: 180 },
          viewport: { width: 800, height: 800 },
          preferred: 'bottom',
        }),
      ).toEqual({ side: 'bottom', top: 162, left: 448 })
    })

    it('clamps vertically near the bottom edge', () => {
      const low = { top: 250, left: 100, width: 50, height: 100 }
      expect(
        computePlacement({
          anchor: low,
          popover: { width: 340, height: 180 },
          viewport: { width: 1200, height: 400 },
          preferred: 'right',
        }),
      ).toEqual({ side: 'right', top: 208, left: 162 })
    })

    it('clamps to the top-left margin', () => {
      const p = computePlacement({ anchor: { top: 10, left: 0, width: 20, height: 20 }, popover, viewport })
      expect(p).toEqual({ side: 'bottom', top: 42, left: 12 })
    })

    it('never returns negative coordinates when the viewport is tiny', () => {
      const p = computePlacement({
        anchor: { top: 0, left: 0, width: 10, height: 10 },
        popover,
        viewport: { width: 200, height: 200 },
      })
      expect(p.left).toBe(12)
      expect(p.top).toBe(12)
    })
  })
})
