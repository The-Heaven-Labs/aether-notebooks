import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TourOverlay } from './TourOverlay'
import { TOUR_ANCHOR } from './anchors'
import { emitTourEvent } from './events'
import type { TourDefinition } from './types'

const tour: TourDefinition = {
  id: 'files',
  label: 'Files',
  steps: [
    { id: 'a', title: 'Everything starts here', body: 'Files holds notebooks.', anchor: 'sidebar.files' },
    { id: 'b', title: 'Create from here', body: 'New notebook, new dashboard.' },
  ],
}

const baseProps = { tour, index: 0, onNext: vi.fn(), onBack: vi.fn(), onSkip: vi.fn() }

/** A visible rect so the cutout resolves in jsdom (which reports 0x0). */
function mockRect(el: Element, top = 100, left = 40, width = 200, height = 40) {
  el.getBoundingClientRect = () => ({
    top, left, width, height, right: left + width, bottom: top + height,
    x: left, y: top, toJSON: () => ({}),
  })
}

/** Appends an anchor; callers remove it in a `finally`. */
function appendAnchor(name: string, top = 100, left = 40, width = 200, height = 40): HTMLElement {
  const el = document.createElement('div')
  el.setAttribute('data-tour', name)
  mockRect(el, top, left, width, height)
  document.body.appendChild(el)
  return el
}

function stubMatchMedia(matches: boolean): () => void {
  const original = window.matchMedia
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
  return () => { window.matchMedia = original }
}

/** jsdom reports no client rects, and the focus trap filters on them. */
function stubClientRects(): () => void {
  const original = Element.prototype.getClientRects
  Element.prototype.getClientRects = function () {
    return [{ width: 1, height: 1, top: 0, left: 0, right: 1, bottom: 1, x: 0, y: 0, toJSON: () => ({}) }] as unknown as DOMRectList
  }
  return () => { Element.prototype.getClientRects = original }
}

describe('TourOverlay', () => {
  it('renders the step, progress label, and dialog semantics', () => {
    render(<TourOverlay {...baseProps} />)
    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeTruthy()
    expect(dialog.getAttribute('aria-modal')).toBeNull()
    expect(screen.getByText('Everything starts here')).toBeTruthy()
    expect(screen.getByText('01 / 02 · FILES')).toBeTruthy()
  })

  it('skips from every step', async () => {
    const onSkip = vi.fn()
    render(<TourOverlay {...baseProps} onSkip={onSkip} />)
    await userEvent.click(screen.getByRole('button', { name: /skip tour/i }))
    expect(onSkip).toHaveBeenCalledOnce()
  })

  it('hides Back on the first step', () => {
    render(<TourOverlay {...baseProps} />)
    expect(screen.queryByRole('button', { name: /^back$/i })).toBeNull()
  })

  it('renders a centered card when the anchor is missing', () => {
    const { container } = render(<TourOverlay {...baseProps} />)
    expect(container.ownerDocument.querySelector('[data-tour-cutout]')).toBeNull()
  })

  it('advances when the step event fires', () => {
    const onNext = vi.fn()
    const advancing: TourDefinition = {
      id: 'files', label: 'Files',
      steps: [{ id: 'a', title: 'Run it', body: 'Press run.', advanceOn: 'cell.run' }],
    }
    render(<TourOverlay tour={advancing} index={0} onNext={onNext} onBack={vi.fn()} onSkip={vi.fn()} />)
    act(() => emitTourEvent('cell.run'))
    expect(onNext).toHaveBeenCalled()
  })

  it('advances once for two events in the same tick', () => {
    const onNext = vi.fn()
    const advancing: TourDefinition = {
      id: 'files', label: 'Files',
      steps: [{ id: 'a', title: 'Run it', body: 'Press run.', advanceOn: 'cell.run' }],
    }
    render(<TourOverlay tour={advancing} index={0} onNext={onNext} onBack={vi.fn()} onSkip={vi.fn()} />)
    act(() => {
      emitTourEvent('cell.run')
      emitTourEvent('cell.run')
    })
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('re-advances the same step after Back', async () => {
    const onNext = vi.fn()
    const advancing: TourDefinition = {
      id: 'files', label: 'Files',
      steps: [
        { id: 'a', title: 'Run it', body: 'Press run.', advanceOn: 'cell.run' },
        { id: 'b', title: 'Next up', body: 'Keep going.' },
      ],
    }
    function Harness() {
      const [index, setIndex] = useState(0)
      return (
        <TourOverlay
          tour={advancing}
          index={index}
          onNext={() => { onNext(); setIndex(i => Math.min(i + 1, 1)) }}
          onBack={() => setIndex(i => Math.max(i - 1, 0))}
          onSkip={vi.fn()}
        />
      )
    }
    render(<Harness />)
    act(() => emitTourEvent('cell.run'))
    expect(onNext).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole('button', { name: /^back$/i }))
    act(() => emitTourEvent('cell.run'))
    expect(onNext).toHaveBeenCalledTimes(2)
  })

  it('shows the waiting label on an advancing step', () => {
    const advancing: TourDefinition = {
      id: 'files', label: 'Files',
      steps: [{ id: 'a', title: 'Run it', body: 'Press run.', anchor: TOUR_ANCHOR.notebook.run, advanceOn: 'cell.run' }],
    }
    render(<TourOverlay tour={advancing} index={0} onNext={vi.fn()} onBack={vi.fn()} onSkip={vi.fn()} />)
    expect(screen.getByText(/WAITING FOR RUN/)).toBeTruthy()
  })

  it('clicks the anchored element when Do it for me is used', async () => {
    const onClick = vi.fn()
    const btn = document.createElement('button')
    btn.setAttribute('data-tour', 'cell.run')
    mockRect(btn, 10, 10, 80, 24)
    btn.addEventListener('click', onClick)
    document.body.appendChild(btn)
    try {
      const advancing: TourDefinition = {
        id: 'files', label: 'Files',
        steps: [{ id: 'a', title: 'Run it', body: 'Press run.', anchor: 'cell.run', advanceOn: 'cell.run', clickToAdvance: true }],
      }
      render(<TourOverlay tour={advancing} index={0} onNext={vi.fn()} onBack={vi.fn()} onSkip={vi.fn()} />)
      await userEvent.click(await screen.findByRole('button', { name: /do it for me/i }))
      expect(onClick).toHaveBeenCalledOnce()
    } finally {
      btn.remove()
    }
  })

  it('does not offer Do it for me when the anchor is missing', () => {
    const advancing: TourDefinition = {
      id: 'files', label: 'Files',
      steps: [{ id: 'a', title: 'Run it', body: 'Press run.', anchor: TOUR_ANCHOR.agents.composer, advanceOn: 'cell.run', clickToAdvance: true }],
    }
    render(<TourOverlay tour={advancing} index={0} onNext={vi.fn()} onBack={vi.fn()} onSkip={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /do it for me/i })).toBeNull()
  })

  it('does not offer Do it for me without clickToAdvance', async () => {
    const el = appendAnchor('cell.run')
    try {
      const advancing: TourDefinition = {
        id: 'files', label: 'Files',
        steps: [{ id: 'a', title: 'Run it', body: 'Press run.', anchor: 'cell.run', advanceOn: 'cell.run' }],
      }
      render(<TourOverlay tour={advancing} index={0} onNext={vi.fn()} onBack={vi.fn()} onSkip={vi.fn()} />)
      await waitFor(() => expect(document.querySelector('[data-tour-cutout]')).not.toBeNull())
      expect(screen.queryByRole('button', { name: /do it for me/i })).toBeNull()
    } finally {
      el.remove()
    }
  })

  it('returns focus to the dialog when Do it for me advances', async () => {
    const el = appendAnchor('cell.run')
    try {
      const advancing: TourDefinition = {
        id: 'files', label: 'Files',
        steps: [
          { id: 'a', title: 'Run it', body: 'Press run.', anchor: 'cell.run', advanceOn: 'cell.run', clickToAdvance: true },
          { id: 'b', title: 'Next up', body: 'Keep going.' },
        ],
      }
      const props = { tour: advancing, onNext: vi.fn(), onBack: vi.fn(), onSkip: vi.fn() }
      const { rerender } = render(<TourOverlay {...props} index={0} />)
      await userEvent.click(await screen.findByRole('button', { name: /do it for me/i }))
      const dialog = screen.getByRole('dialog')
      expect(dialog).not.toHaveFocus()
      rerender(<TourOverlay {...props} index={1} />)
      await waitFor(() => expect(dialog).toHaveFocus())
    } finally {
      el.remove()
    }
  })

  it('marks the resolved anchor so hover-only controls stay visible', async () => {
    const el = appendAnchor('sidebar.files')
    try {
      const { rerender } = render(<TourOverlay {...baseProps} index={0} />)
      await waitFor(() => expect(el.hasAttribute('data-tour-active')).toBe(true))

      rerender(<TourOverlay {...baseProps} index={1} />)
      await waitFor(() => expect(el.hasAttribute('data-tour-active')).toBe(false))
    } finally {
      el.remove()
    }
  })

  it('drops the anchor marker on unmount', async () => {
    const el = appendAnchor('sidebar.files')
    try {
      const { unmount } = render(<TourOverlay {...baseProps} index={0} />)
      await waitFor(() => expect(el.hasAttribute('data-tour-active')).toBe(true))
      unmount()
      expect(el.hasAttribute('data-tour-active')).toBe(false)
    } finally {
      el.remove()
    }
  })

  it('resolves an anchor that appears after the step mounts', async () => {
    const { container } = render(<TourOverlay {...baseProps} />)
    const doc = container.ownerDocument
    // Let every measurement scheduled by the mount run first, so only the
    // late-arrival path can resolve the anchor.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(doc.querySelector('[data-tour-cutout]')).toBeNull()

    const el = appendAnchor('sidebar.files', 100, 40, 200, 40)
    try {
      const cutout = await waitFor(() => {
        const node = doc.querySelector<HTMLElement>('[data-tour-cutout]')
        expect(node).not.toBeNull()
        return node!
      })
      // The appended rect (200x40) plus CUTOUT_PADDING (6) on each side.
      expect(cutout.style.width).toBe('212px')
      expect(cutout.style.height).toBe('52px')
    } finally {
      el.remove()
    }
  })

  it('re-arms the size watcher when an anchor resolves late', async () => {
    const original = globalThis.ResizeObserver
    const observed: Element[] = []
    class FakeResizeObserver {
      observe = (target: Element) => { observed.push(target) }
      unobserve = () => {}
      disconnect = () => {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const { container } = render(<TourOverlay {...baseProps} />)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    // No anchor at mount, so nothing is watched yet.
    expect(observed).toHaveLength(0)

    const el = appendAnchor('sidebar.files', 100, 40, 200, 40)
    try {
      await waitFor(() => {
        expect(container.ownerDocument.querySelector('[data-tour-cutout]')).not.toBeNull()
      })
      await waitFor(() => expect(observed).toContain(el))
    } finally {
      el.remove()
      globalThis.ResizeObserver = original
    }
  })

  it('draws the cutout and reticle around an anchored element', async () => {
    const el = appendAnchor('sidebar.files')
    try {
      const { container } = render(<TourOverlay {...baseProps} />)
      await waitFor(() => {
        expect(container.ownerDocument.querySelector('[data-tour-cutout]')).not.toBeNull()
      })
      expect(container.ownerDocument.querySelectorAll('[data-tour-reticle]')).toHaveLength(4)
    } finally {
      el.remove()
    }
  })

  it('keeps the cutout clickable while the scrim blocks the rest', async () => {
    const el = appendAnchor('sidebar.files')
    try {
      const { container } = render(<TourOverlay {...baseProps} />)
      const doc = container.ownerDocument
      await waitFor(() => expect(doc.querySelector('[data-tour-cutout]')).not.toBeNull())
      const scrims = doc.querySelectorAll<HTMLElement>('.tour-scrim')
      expect(scrims).toHaveLength(4)
      // The scrim is paint-only: wheel and touch must reach the page below.
      scrims.forEach(scrim => expect(scrim.style.pointerEvents).toBe('none'))
      expect(doc.querySelector<HTMLElement>('.tour-root')?.style.pointerEvents).toBe('none')
      expect(doc.querySelector<HTMLElement>('[data-tour-cutout]')?.style.pointerEvents).toBe('none')
    } finally {
      el.remove()
    }
  })

  it('re-centers an anchorless card after a resize', async () => {
    const width = window.innerWidth
    const height = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
    try {
      render(<TourOverlay {...baseProps} index={1} />)
      const dialog = screen.getByRole('dialog')
      expect(dialog.style.left).toBe('342px')
      expect(dialog.style.top).toBe('289px')

      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
      act(() => { window.dispatchEvent(new Event('resize')) })

      await waitFor(() => expect(dialog.style.left).toBe('80px'))
      expect(dialog.style.top).toBe('255px')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
    }
  })

  it('docks the card to the bottom on mobile and skips placement', async () => {
    const el = appendAnchor('sidebar.files')
    const scrollIntoView = vi.fn()
    el.scrollIntoView = scrollIntoView
    const width = window.innerWidth
    const height = window.innerHeight
    const restoreMatchMedia = stubMatchMedia(true)
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    try {
      render(<TourOverlay {...baseProps} />)
      const dialog = screen.getByRole('dialog')
      expect(dialog.style.left).toBe('0px')
      expect(dialog.style.right).toBe('0px')
      expect(dialog.style.bottom).toBe('0px')
      expect(dialog.style.top).toBe('')
      expect(dialog.style.borderTopLeftRadius).toBe('4px')
      expect(dialog.style.borderBottomLeftRadius).toBe('0px')
      expect(dialog.style.overflowY).toBe('auto')
      expect(dialog.style.maxHeight).toContain('100dvh')
      expect(dialog.style.paddingBottom).toContain('safe-area-inset-bottom')
      // scrollIntoView walks the anchor's real scrollable ancestor (the cursor
      // body on mobile is an inner `main`, not the window).
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' }))
    } finally {
      restoreMatchMedia()
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
      el.remove()
    }
  })

  it('does not skip on Escape while typing in a field', async () => {
    const onSkip = vi.fn()
    render(<TourOverlay {...baseProps} onSkip={onSkip} />)
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    try {
      await userEvent.keyboard('{Escape}')
      expect(onSkip).not.toHaveBeenCalled()
    } finally {
      input.remove()
    }
  })

  it('keeps Escape live while an aria-modal layer is present', async () => {
    const onSkip = vi.fn()
    render(<TourOverlay {...baseProps} onSkip={onSkip} />)
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    document.body.appendChild(modal)
    try {
      await userEvent.keyboard('{Escape}')
      expect(onSkip).toHaveBeenCalledOnce()
    } finally {
      modal.remove()
    }
  })

  it('wraps Shift+Tab from the container to the last control', async () => {
    const restoreRects = stubClientRects()
    try {
      render(<TourOverlay {...baseProps} index={1} />)
      expect(screen.getByRole('dialog')).toHaveFocus()
      await userEvent.tab({ shift: true })
      expect(screen.getByRole('button', { name: /^done$/i })).toHaveFocus()
    } finally {
      restoreRects()
    }
  })

  it('swallows a click outside the cutout before it reaches the page', async () => {
    const el = appendAnchor('sidebar.files')
    const onDocumentClick = vi.fn()
    const onPageClick = vi.fn()
    const pageButton = document.createElement('button')
    pageButton.addEventListener('click', onPageClick)
    document.body.appendChild(pageButton)
    document.addEventListener('click', onDocumentClick)
    try {
      const { container } = render(<TourOverlay {...baseProps} />)
      await waitFor(() => expect(container.ownerDocument.querySelector('[data-tour-cutout]')).not.toBeNull())

      // The scrim is pointer-transparent, so the event would otherwise land on
      // whatever sits under it (here, the page body).
      await userEvent.click(document.body)
      expect(onDocumentClick).not.toHaveBeenCalled()

      await userEvent.click(pageButton)
      expect(onPageClick).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('click', onDocumentClick)
      pageButton.remove()
      el.remove()
    }
  })

  it('lets a click through the cutout and at the popover', async () => {
    const el = appendAnchor('sidebar.files')
    const onDocumentClick = vi.fn()
    document.addEventListener('click', onDocumentClick)
    try {
      render(<TourOverlay {...baseProps} />)
      await waitFor(() => expect(document.querySelector('[data-tour-cutout]')).not.toBeNull())

      // Coordinates inside the cutout: the anchored control stays live.
      fireEvent.mouseDown(document.body, { clientX: 100, clientY: 110 })
      fireEvent.click(document.body, { clientX: 100, clientY: 110, bubbles: true })
      expect(onDocumentClick).toHaveBeenCalledTimes(1)

      // The popover's own controls are never blocked.
      await userEvent.click(screen.getByRole('button', { name: /^next$/i }))
      expect(onDocumentClick).toHaveBeenCalledTimes(2)
    } finally {
      document.removeEventListener('click', onDocumentClick)
      el.remove()
    }
  })

  it('labels a waiting step Skip for now instead of Next', async () => {
    const onNext = vi.fn()
    const advancing: TourDefinition = {
      id: 'files', label: 'Files',
      steps: [
        { id: 'a', title: 'Run it', body: 'Press run.', advanceOn: 'cell.run' },
        { id: 'b', title: 'Next up', body: 'Keep going.' },
      ],
    }
    render(<TourOverlay tour={advancing} index={0} onNext={onNext} onBack={vi.fn()} onSkip={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /^next$/i })).toBeNull()
    const skipForNow = screen.getByRole('button', { name: /skip for now/i })
    expect(skipForNow).toBeEnabled()
    await userEvent.click(skipForNow)
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('re-measures when the anchor box changes', async () => {
    let height = 40
    const el = document.createElement('div')
    el.setAttribute('data-tour', 'sidebar.files')
    el.getBoundingClientRect = () => ({
      top: 100, left: 40, width: 200, height, right: 240, bottom: 100 + height,
      x: 40, y: 100, toJSON: () => ({}),
    })
    document.body.appendChild(el)

    const original = globalThis.ResizeObserver
    class FakeResizeObserver {
      static instances: FakeResizeObserver[] = []
      observed: Element[] = []
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        FakeResizeObserver.instances.push(this)
      }
      observe = (target: Element) => { this.observed.push(target) }
      unobserve = () => {}
      disconnect = () => {}
      trigger = () => { this.cb([], this as unknown as ResizeObserver) }
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    try {
      const { container } = render(<TourOverlay {...baseProps} />)
      const cutout = await waitFor(() => {
        const node = container.ownerDocument.querySelector<HTMLElement>('[data-tour-cutout]')
        expect(node).not.toBeNull()
        return node!
      })
      expect(cutout.style.height).toBe('52px')
      expect(FakeResizeObserver.instances).toHaveLength(1)
      expect(FakeResizeObserver.instances[0].observed).toContain(el)

      height = 160
      act(() => FakeResizeObserver.instances[0].trigger())

      await waitFor(() => expect(cutout.style.height).toBe('172px'))
    } finally {
      globalThis.ResizeObserver = original
      el.remove()
    }
  })
})
