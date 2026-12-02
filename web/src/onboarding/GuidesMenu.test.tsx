import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '../test/server'
import { renderWithProviders } from '../test/utils'

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  status: vi.fn(),
  retry: vi.fn(),
  openSample: vi.fn(),
  unavailable: false,
  ready: true,
  active: null as { id: string; index: number } | null,
  pending: false,
  sampleError: null as string | null,
}))

// A fixed catalog: the temporary tours in ./tours have no requiresAgents entry,
// so the gating test supplies its own.
vi.mock('./tours', () => ({
  TOURS: [
    { id: 'notebook', label: 'Notebook basics', steps: [] },
    { id: 'files', label: 'Files & folders', steps: [] },
    { id: 'dashboards', label: 'Dashboards', steps: [] },
    { id: 'connectors', label: 'Connectors', requiresAgents: true, steps: [] },
    { id: 'sharing', label: 'Sharing', steps: [] },
  ],
}))

vi.mock('./TourProvider', () => ({
  useTours: () => ({
    start: mocks.start,
    status: mocks.status,
    retry: mocks.retry,
    unavailable: mocks.unavailable,
    ready: mocks.ready,
    active: mocks.active,
  }),
}))

vi.mock('./useStarterNotebook', () => ({
  useStarterNotebook: () => ({
    open: mocks.openSample,
    pending: mocks.pending,
    error: mocks.sampleError,
  }),
}))

import { GuidesMenu } from './GuidesMenu'

function renderMenu(onShowShortcuts?: () => void) {
  return renderWithProviders(<GuidesMenu onShowShortcuts={onShowShortcuts} />)
}

const trigger = () => screen.getByRole('button', { name: 'Guides' })
const panel = () => screen.getByRole('group', { name: 'Guides' })

/** Pin the viewport below the 768px dock breakpoint. */
function stubNarrowViewport() {
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
    matches: query.includes('max-width'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })))
}

describe('GuidesMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    mocks.unavailable = false
    mocks.ready = true
    mocks.active = null
    mocks.pending = false
    mocks.sampleError = null
    mocks.status.mockImplementation((id: string) => {
      switch (id) {
        case 'notebook': return 'completed'
        case 'files': return 'skipped'
        case 'dashboards': return 'seen'
        default: return 'unseen'
      }
    })
    // One agent by default, so requiresAgents rows stay runnable.
    server.use(http.get('/api/v1/agents', () => HttpResponse.json([{ id: 'agent-1' }])))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens the panel with one status per tour', async () => {
    const user = userEvent.setup()
    renderMenu()

    await user.click(trigger())

    expect(panel()).toBeInTheDocument()
    expect(trigger()).toHaveAttribute('aria-expanded', 'true')
    expect(trigger()).toHaveAttribute('aria-controls', 'guides-menu')
    expect(screen.getByRole('button', { name: /notebook basics/i })).toHaveTextContent('Done')
    expect(screen.getByRole('button', { name: /files & folders/i })).toHaveTextContent('Skipped')
    expect(screen.getByRole('button', { name: /dashboards/i })).toHaveTextContent('In progress')
    expect(screen.getByRole('button', { name: /connectors/i })).toHaveTextContent('Not started')
    // Focus lands on the first row.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /notebook basics/i })).toHaveFocus(),
    )
  })

  it('starts a page-anchored tour in place from the top', async () => {
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    await user.click(screen.getByRole('button', { name: /files & folders/i }))

    expect(mocks.start).toHaveBeenCalledWith('files', { force: true })
    expect(sessionStorage.getItem('aether:tour:replay')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull()
    expect(trigger()).toHaveFocus()
  })

  it('resumes a seen tour instead of restarting it', async () => {
    mocks.status.mockImplementation((id: string) => (id === 'files' ? 'seen' : 'unseen'))
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    await user.click(screen.getByRole('button', { name: /files & folders/i }))

    expect(mocks.start).toHaveBeenCalledWith('files', undefined)
  })

  it('hands a context tour to its page instead of starting centered cards', async () => {
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    const dashboards = screen.getByRole('button', { name: /dashboards/i })
    // The row tells the user how to continue once the menu closes.
    expect(dashboards).toHaveAttribute('title', 'Open a dashboard')
    await user.click(dashboards)

    expect(sessionStorage.getItem('aether:tour:replay')).toBe('dashboards')
    expect(mocks.start).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull()
  })

  it('leaves a panel-anchored tour to the panel it lives in', async () => {
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    const sharing = screen.getByRole('button', { name: /sharing/i })
    expect(sharing).toHaveAttribute('title', "Open a resource's Permissions panel")
    await user.click(sharing)

    expect(sessionStorage.getItem('aether:tour:replay')).toBe('sharing')
    expect(mocks.start).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull()
  })

  it('shows a loading line until progress is ready, then the rows', async () => {
    mocks.ready = false
    const user = userEvent.setup()
    const view = renderMenu()
    await user.click(trigger())

    expect(screen.getByText('Loading guides…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /notebook basics/i })).toBeNull()
    // The sample notebook does not depend on progress.
    expect(screen.getByRole('button', { name: 'Open the sample notebook' })).toBeEnabled()

    mocks.ready = true
    view.rerender(<GuidesMenu />)

    expect(screen.queryByText('Loading guides…')).toBeNull()
    expect(screen.getByRole('button', { name: /notebook basics/i })).toBeInTheDocument()
  })

  it('disables a requiresAgents row when the org has no agents', async () => {
    server.use(http.get('/api/v1/agents', () => HttpResponse.json([])))
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    const connectors = screen.getByRole('button', { name: /connectors/i })
    await waitFor(() => expect(connectors).toHaveAttribute('aria-disabled', 'true'))
    expect(connectors).toHaveTextContent('Needs an agent')
    // The row stays focusable even though it cannot start a tour.
    expect(connectors).not.toBeDisabled()

    await user.click(connectors)
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it('keeps a requiresAgents row runnable when the agents request fails', async () => {
    server.use(http.get('/api/v1/agents', () => HttpResponse.json({ error: 'offline' }, { status: 500 })))
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    const connectors = screen.getByRole('button', { name: /connectors/i })
    await waitFor(() => expect(connectors).toHaveTextContent('Not started'))
    expect(connectors).not.toHaveAttribute('aria-disabled')

    await user.click(connectors)
    // Page-anchored: the menu hands the replay to the Connectors page.
    expect(sessionStorage.getItem('aether:tour:replay')).toBe('connectors')
  })

  it('opens the sample notebook', async () => {
    mocks.openSample.mockResolvedValue(true)
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    await user.click(screen.getByRole('button', { name: 'Open the sample notebook' }))

    expect(mocks.openSample).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull()
  })

  it('disables the sample notebook row while a request is pending', async () => {
    mocks.pending = true
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    expect(screen.getByRole('button', { name: 'Open the sample notebook' })).toBeDisabled()
  })

  it('shows the sample-notebook failure inline', async () => {
    mocks.sampleError = 'Could not open the sample notebook. Try again.'
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    expect(screen.getByRole('status')).toHaveTextContent('Could not open the sample notebook')
  })

  it('opens the keyboard shortcuts sheet when wired and restores focus', async () => {
    const onShowShortcuts = vi.fn()
    const user = userEvent.setup()
    renderMenu(onShowShortcuts)
    await user.click(trigger())

    await user.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }))

    expect(onShowShortcuts).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull()
    expect(trigger()).toHaveFocus()
  })

  it('hides the keyboard shortcuts row without a handler', async () => {
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    expect(screen.queryByRole('button', { name: 'Keyboard shortcuts' })).toBeNull()
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())
    await waitFor(() => expect(panel()).toBeInTheDocument())

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull()
    expect(trigger()).toHaveFocus()
  })

  it('closes when a tour becomes active', async () => {
    const user = userEvent.setup()
    const view = renderMenu()
    await user.click(trigger())
    expect(panel()).toBeInTheDocument()

    mocks.active = { id: 'files', index: 0 }
    view.rerender(<GuidesMenu />)

    await waitFor(() => expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull())
  })

  it('closes on an outside mousedown', async () => {
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    await user.click(document.body)

    expect(screen.queryByRole('group', { name: 'Guides' })).toBeNull()
  })

  it('offers a retry when progress is unavailable', async () => {
    mocks.unavailable = true
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    expect(screen.getByText('Guides are unavailable right now.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /notebook basics/i })).toBeNull()
    // The sample notebook does not depend on progress.
    expect(screen.getByRole('button', { name: 'Open the sample notebook' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(mocks.retry).toHaveBeenCalledTimes(1)
  })

  it('docks the panel under the top bar on a narrow viewport', async () => {
    stubNarrowViewport()
    const user = userEvent.setup()
    renderMenu()
    await user.click(trigger())

    await waitFor(() => expect(panel()).toHaveStyle({ position: 'fixed' }))
    // The docked layout replaces the 260px right-aligned popover; the visual
    // tokens are the same object as the wide variant (jsdom drops var() shorthands).
    expect(panel()).toHaveStyle({
      top: '52px',
      left: '12px',
      right: '12px',
      width: 'auto',
    })
  })
})
