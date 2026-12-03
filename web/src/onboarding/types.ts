import type { TourAnchor } from './anchors'
import type { Side } from './computePlacement'

export type TourId = 'notebook' | 'files' | 'connectors' | 'dashboards' | 'sharing' | 'agents'

export type TourStatus = 'seen' | 'completed' | 'skipped'

export type TourEventName =
  | 'cell.run'
  | 'cell.added'
  | 'cell.view.changed'
  | 'session.created'
  | 'slash.opened'

export interface TourStep {
  id: string
  /** TOUR_ANCHOR value. Omit for a centered card. */
  anchor?: TourAnchor
  title: string
  body: string
  placement?: 'auto' | Side
  advanceOn?: TourEventName
  /**
   * The tour may perform the step's action for the user ("Do it for me").
   * Opt-in per step, and only for idempotent controls (run, add, open) — never
   * for actions that send a message or create something irreversible.
   */
  clickToAdvance?: boolean
  /** When false, the anchored control is highlighted but not clickable during the step. */
  allowAnchorClick?: boolean
  primaryLabel?: string
  padding?: number
}

export interface TourDefinition {
  id: TourId
  label: string
  /** Auto-start requires the org to have at least one configured agent. */
  requiresAgents?: boolean
  steps: TourStep[]
}

export interface TourProgress {
  status: TourStatus
  /** Last visited step; 0 means "no resume point". */
  step?: number
  completed_at?: string
}

export interface OnboardingDoc {
  version: number
  // The Go handler always serializes these three; '' / false are its
  // "absent" values (no omitempty on the wire).
  legacy: boolean
  tours: Partial<Record<TourId, TourProgress>>
  starter_notebook_id: string
  starter_dashboard_id: string
  checklist_dismissed: boolean
}
