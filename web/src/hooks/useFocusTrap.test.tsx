import { useRef } from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useFocusTrap } from './useFocusTrap'

function Harness() {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref)
  return (
    <div ref={ref} tabIndex={-1} data-testid="trap">
      <button type="button">First</button>
      <button type="button">Last</button>
    </div>
  )
}

/** jsdom reports no client rects, and the trap filters on them. */
function stubClientRects(): () => void {
  const original = Element.prototype.getClientRects
  Element.prototype.getClientRects = function () {
    return [{ width: 1, height: 1, top: 0, left: 0, right: 1, bottom: 1, x: 0, y: 0, toJSON: () => ({}) }] as unknown as DOMRectList
  }
  return () => { Element.prototype.getClientRects = original }
}

describe('useFocusTrap', () => {
  it('focuses the container and wraps Tab at both boundaries', async () => {
    const restoreRects = stubClientRects()
    const trigger = document.createElement('button')
    trigger.textContent = 'Trigger'
    document.body.appendChild(trigger)
    trigger.focus()
    try {
      const { unmount } = render(<Harness />)
      const container = screen.getByTestId('trap')
      expect(container).toHaveFocus()

      // The container is focused on mount; Shift+Tab must enter at the end,
      // not escape the dialog.
      await userEvent.tab({ shift: true })
      expect(screen.getByRole('button', { name: 'Last' })).toHaveFocus()

      // Tab from the last control wraps to the first.
      await userEvent.tab()
      expect(screen.getByRole('button', { name: 'First' })).toHaveFocus()

      unmount()
      expect(trigger).toHaveFocus()
    } finally {
      restoreRects()
      trigger.remove()
    }
  })
})
