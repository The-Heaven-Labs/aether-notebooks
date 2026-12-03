import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import type { OnboardingDoc } from './types'

const navigate = vi.fn()

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>()
  return { ...actual, useNavigate: () => navigate }
})

vi.mock('./progressApi', () => ({
  createStarterNotebook: vi.fn(async () => ({ notebook_id: 'nb-1', created: true })),
}))

import { createStarterNotebook } from './progressApi'
import { FirstRunRedirect } from './FirstRunRedirect'

const createStarterMock = vi.mocked(createStarterNotebook)

function doc(overrides: Partial<OnboardingDoc> = {}): OnboardingDoc {
  return {
    version: 1,
    legacy: false,
    tours: {},
    starter_notebook_id: '',
    starter_dashboard_id: '',
    checklist_dismissed: false,
    ...overrides,
  }
}

describe('FirstRunRedirect', () => {
  beforeEach(() => {
    navigate.mockClear()
    createStarterMock.mockClear()
    createStarterMock.mockResolvedValue({ notebook_id: 'nb-1', created: true })
    sessionStorage.clear()
    localStorage.clear()
  })

  it('creates the starter notebook and navigates with the tour param', async () => {
    render(<FirstRunRedirect doc={doc()} pathname="/" />)

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/notebooks/nb-1?tour=first-notebook', {
        replace: true,
      }),
    )
    expect(createStarterMock).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem('aether:firstLightRedirected')).toBe('1')
  })

  it('posts even with a stored id and navigates to the returned notebook', async () => {
    createStarterMock.mockResolvedValue({ notebook_id: 'nb-org-scoped', created: false })
    render(<FirstRunRedirect doc={doc({ starter_notebook_id: 'nb-other-org' })} pathname="/" />)

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/notebooks/nb-org-scoped?tour=first-notebook', {
        replace: true,
      }),
    )
    expect(createStarterMock).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem('aether:firstLightRedirected')).toBe('1')
  })

  it('does nothing for legacy accounts', async () => {
    render(<FirstRunRedirect doc={doc({ legacy: true })} pathname="/" />)
    await Promise.resolve()

    expect(navigate).not.toHaveBeenCalled()
    expect(createStarterMock).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('aether:firstLightRedirected')).toBeNull()
  })

  it('does nothing when progress already records the notebook tour', async () => {
    render(
      <FirstRunRedirect
        doc={doc({ tours: { notebook: { status: 'completed' } } })}
        pathname="/"
      />,
    )
    await Promise.resolve()

    expect(navigate).not.toHaveBeenCalled()
    expect(createStarterMock).not.toHaveBeenCalled()
  })

  it('never hijacks a deep link', async () => {
    render(<FirstRunRedirect doc={doc()} pathname="/notebooks/nb-5" />)
    await Promise.resolve()

    expect(navigate).not.toHaveBeenCalled()
    expect(createStarterMock).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('aether:firstLightRedirected')).toBeNull()
  })

  it('does nothing while the kill switch is set', async () => {
    localStorage.setItem('aether:onboarding:disabled', '1')
    render(<FirstRunRedirect doc={doc()} pathname="/" />)
    await Promise.resolve()

    expect(navigate).not.toHaveBeenCalled()
    expect(createStarterMock).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('aether:firstLightRedirected')).toBeNull()
  })

  it('redirects only once per browser session', async () => {
    sessionStorage.setItem('aether:firstLightRedirected', '1')
    render(<FirstRunRedirect doc={doc()} pathname="/" />)
    await Promise.resolve()

    expect(navigate).not.toHaveBeenCalled()
    expect(createStarterMock).not.toHaveBeenCalled()
  })

  it('does not redirect again after a remount in the same session', async () => {
    const first = render(<FirstRunRedirect doc={doc()} pathname="/" />)
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1))
    first.unmount()

    render(<FirstRunRedirect doc={doc()} pathname="/" />)
    await Promise.resolve()

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(createStarterMock).toHaveBeenCalledTimes(1)
  })

  it('swallows a failed starter creation and still marks the session', async () => {
    createStarterMock.mockRejectedValue(new Error('offline'))
    render(<FirstRunRedirect doc={doc()} pathname="/" />)

    await waitFor(() => expect(createStarterMock).toHaveBeenCalledTimes(1))
    await Promise.resolve()

    expect(navigate).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('aether:firstLightRedirected')).toBe('1')
  })
})
