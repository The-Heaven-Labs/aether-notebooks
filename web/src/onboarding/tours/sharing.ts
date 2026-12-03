import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

/**
 * The Sharing tour. Every step lives in the Permissions panel, so the provider
 * keeps the tour active across resource changes and renders a centered card
 * while no panel is open.
 */
export const sharingTour: TourDefinition = {
  id: 'sharing',
  label: 'Sharing',
  steps: [
    { id: 'sharing-access', anchor: TOUR_ANCHOR.sharing.panel, title: 'Access is explicit', body: "Org admins can see everything. For everyone else, access is explicit — every resource has an owner and an ACL." },
    { id: 'sharing-subjects', anchor: TOUR_ANCHOR.sharing.subjects, title: 'People, groups, everyone', body: 'Grant to a person, a group, or the whole org. Folder grants carry down to everything inside.' },
    { id: 'sharing-actions', anchor: TOUR_ANCHOR.sharing.actions, title: 'The smallest grant that works', body: 'View reads. Edit changes. Run executes. Share re-grants. Give only what the task needs.' },
    { id: 'sharing-pending', anchor: TOUR_ANCHOR.sharing.subjects, title: 'Invite before they arrive', body: 'Add an email that has no account yet. The access lands the first time they sign in.' },
  ],
}
