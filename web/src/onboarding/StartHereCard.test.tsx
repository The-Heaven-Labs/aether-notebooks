import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  dismissChecklist: vi.fn(),
  pending: false,
  error: null as string | null,
}))

vi.mock('./TourProvider', () => ({
  useTours: () => ({ dismissChecklist: mocks.dismissChecklist }),
}))

vi.mock('./useStarterNotebook', () => ({
  useStarterNotebook: () => ({
    open: mocks.open,
    pending: mocks.pending,
    error: mocks.error,
  }),
}))

import { StartHereCard } from './StartHereCard'

describe('StartHereCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pending = false
    mocks.error = null
    mocks.open.mockResolvedValue(true)
  })

  it('names the card and lists the three steps', () => {
    render(<StartHereCard isAdmin />)

    expect(screen.getByRole('region', { name: 'Start here' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Your first notebook' })).toBeInTheDocument()
    expect(screen.getByText('Connect your data')).toBeInTheDocument()
    expect(screen.getByText('Run a query')).toBeInTheDocument()
    expect(screen.getByText('Share it')).toBeInTheDocument()
  })

  it('tells non-admins to ask an admin for the data connection', () => {
    render(<StartHereCard isAdmin={false} />)

    expect(screen.getByText(/ask an admin/)).toBeInTheDocument()
  })

  it('does not show the admin hint to admins', () => {
    render(<StartHereCard isAdmin />)

    expect(screen.queryByText(/ask an admin/)).toBeNull()
  })

  it('opens the sample notebook from the primary action', async () => {
    const user = userEvent.setup()
    render(<StartHereCard isAdmin />)

    await user.click(screen.getByRole('button', { name: 'Open the sample notebook' }))

    expect(mocks.open).toHaveBeenCalledTimes(1)
  })

  it('disables the primary action while the notebook is opening', () => {
    mocks.pending = true
    render(<StartHereCard isAdmin />)

    expect(screen.getByRole('button', { name: 'Opening…' })).toBeDisabled()
  })

  it('dismisses the checklist from the close button', async () => {
    const user = userEvent.setup()
    render(<StartHereCard isAdmin />)

    await user.click(screen.getByRole('button', { name: 'Dismiss start here' }))

    expect(mocks.dismissChecklist).toHaveBeenCalledTimes(1)
  })

  it('shows a failure inline', () => {
    mocks.error = 'Could not open the sample notebook. Try again.'
    render(<StartHereCard isAdmin />)

    expect(screen.getByRole('status')).toHaveTextContent('Could not open the sample notebook')
  })
})
