import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import type { OnboardingDoc, TourId } from './types'

const mocks = vi.hoisted(() => ({
  doc: undefined as OnboardingDoc | undefined,
  active: null as { id: TourId; index: number } | null,
  ready: true,
  start: vi.fn(),
  next: vi.fn(),
  back: vi.fn(),
  skip: vi.fn(),
}))

vi.mock('./TourProvider', () => ({ useTours: () => mocks }))

vi.mock('./progressApi', () => ({
  createStarterNotebook: vi.fn(async () => ({ notebook_id: 'nb-1', created: true })),
}))

// A fixed catalog so the assertions do not drift when the real tours land.
vi.mock('./tours', () => ({
  TOURS: [
    {
      id: 'notebook',
      label: 'Notebook',
      steps: [
        { id: 'step-1', title: 'First step', body: 'First body' },
        { id: 'step-2', title: 'Second step', body: 'Second body' },
      ],
    },
  ],
}))

import { renderWithProviders } from '../test/utils'
import { createStarterNotebook } from './progressApi'
import { TourHost } from './TourHost'

const createStarterMock = vi.mocked(createStarterNotebook)

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location">{location.pathname + location.search}</div>
}

function renderHost(initialPath = '/') {
  return renderWithProviders(
    <>
      <TourHost />
      <LocationProbe />
    </>,
    { initialPath },
  )
}

describe('TourHost', () => {
  beforeEach(() => {
    sessionStorage.clear()
    mocks.doc = undefined
    mocks.active = null
    mocks.ready = true
    mocks.start.mockClear()
    mocks.next.mockClear()
    mocks.back.mockClear()
    mocks.skip.mockClear()
    createStarterMock.mockClear()
  })

  it('renders the active tour and wires next, back, and skip', async () => {
    mocks.active = { id: 'notebook', index: 1 }
    renderHost()

    expect(screen.getByText('Second step')).toBeInTheDocument()
    expect(screen.getByText('02 / 02 · NOTEBOOK')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.back).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(mocks.next).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Skip tour' }))
    expect(mocks.skip).toHaveBeenCalledTimes(1)
  })

  it('renders no overlay without an active tour', () => {
    renderHost()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('announces the notebook tour from the legacy first-run deep link and strips the param', async () => {
    renderHost('/notebooks/nb-1?tour=first-notebook')

    await waitFor(() => expect(sessionStorage.getItem('aether:tour:replay')).toBe('notebook'))
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/notebooks/nb-1'),
    )
  })

  it('announces any catalogued tour from a deep link', async () => {
    renderHost('/notebooks/nb-1?tour=notebook')

    await waitFor(() => expect(sessionStorage.getItem('aether:tour:replay')).toBe('notebook'))
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/notebooks/nb-1'),
    )
  })

  it('opens the recipient starter notebook for a portable notebook link', async () => {
    renderHost('/?tour=notebook')

    await waitFor(() => expect(sessionStorage.getItem('aether:tour:replay')).toBe('notebook'))
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/notebooks/nb-1'),
    )
    expect(createStarterMock).toHaveBeenCalledTimes(1)
  })

  it('does not create a starter notebook for a notebook-specific link', async () => {
    renderHost('/notebooks/nb-2?tour=notebook')

    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/notebooks/nb-2'),
    )
    expect(sessionStorage.getItem('aether:tour:replay')).toBe('notebook')
    expect(createStarterMock).not.toHaveBeenCalled()
  })

  it('ignores an unknown tour id and keeps the param', async () => {
    renderHost('/notebooks/nb-1?tour=not-a-tour')
    await Promise.resolve()

    expect(sessionStorage.getItem('aether:tour:replay')).toBeNull()
    expect(screen.getByTestId('location').textContent).toBe('/notebooks/nb-1?tour=not-a-tour')
  })

  it('does not announce without the deep-link param', async () => {
    renderHost('/notebooks/nb-1')
    await Promise.resolve()

    expect(sessionStorage.getItem('aether:tour:replay')).toBeNull()
    expect(screen.getByTestId('location').textContent).toBe('/notebooks/nb-1')
  })

  it('waits for progress before acting on the deep link', async () => {
    mocks.ready = false
    renderHost('/notebooks/nb-1?tour=first-notebook')
    await Promise.resolve()

    expect(sessionStorage.getItem('aether:tour:replay')).toBeNull()
    expect(screen.getByTestId('location').textContent).toBe(
      '/notebooks/nb-1?tour=first-notebook',
    )
  })

  it('does not announce while a tour is active', async () => {
    mocks.active = { id: 'notebook', index: 0 }
    renderHost('/notebooks/nb-1?tour=first-notebook')
    await Promise.resolve()

    expect(sessionStorage.getItem('aether:tour:replay')).toBeNull()
    // The active overlay stays up; the param is not this tour's trigger.
    expect(screen.getByText('First step')).toBeInTheDocument()
  })
})
