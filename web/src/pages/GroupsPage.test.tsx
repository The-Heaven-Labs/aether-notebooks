import { describe, test, expect, beforeEach, vi } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { server } from '../test/server'
import { renderWithProviders } from '../test/utils'
import { GroupsPage } from './GroupsPage'

vi.mock('../components/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const GROUPS = [
  {
    id: 'g-sso', org_id: 'org-1', name: 'platform-guild', display_name: null,
    source: 'sso', member_count: 2, created_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'g-manual', org_id: 'org-1', name: 'Data Team', display_name: null,
    source: 'manual', member_count: 1, created_at: '2026-01-01T00:00:00Z',
  },
]

function serveGroupMembers(groupId: string, members: unknown[]) {
  server.use(
    http.get(`/api/v1/groups/${groupId}/members`, () => HttpResponse.json(members)),
    http.get(`/api/v1/groups/${groupId}/pending-members`, () => HttpResponse.json([])),
  )
}

beforeEach(() => {
  server.use(http.get('/api/v1/groups', () => HttpResponse.json(GROUPS)))
})

describe('GroupsPage member provenance', () => {
  test('an SSO group tags the members an admin added manually', async () => {
    serveGroupMembers('g-sso', [
      { user_id: 'u-1', email: 'dana@example.com', name: 'Dana Reyes', source: 'sso' },
      { user_id: 'u-2', email: 'sam@example.com', name: 'Sam Ortiz', source: 'manual' },
    ])

    renderWithProviders(<GroupsPage />)
    fireEvent.click(await screen.findByRole('button', { name: /platform-guild/ }))

    expect(await screen.findByText(/Sam Ortiz/)).toBeInTheDocument()
    // One synced member and one admin-added member: both provenances are named,
    // so "who is managed manually" is answerable at a glance.
    expect(screen.getAllByText('SSO').length).toBeGreaterThan(0)
    expect(screen.getByText('Manual')).toBeInTheDocument()
  })

  test('a manual group carries no provenance badges', async () => {
    serveGroupMembers('g-manual', [
      { user_id: 'u-1', email: 'dana@example.com', name: 'Dana Reyes', source: 'manual' },
    ])

    renderWithProviders(<GroupsPage />)
    fireEvent.click(await screen.findByRole('button', { name: /Data Team/ }))

    expect(await screen.findByText(/Dana Reyes/)).toBeInTheDocument()
    // Every member of a manual group is manual by definition; tagging each row
    // would be noise, so the badge only appears where it distinguishes.
    expect(screen.queryByText('Manual')).toBeNull()
  })
})
