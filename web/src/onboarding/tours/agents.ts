import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

/**
 * The Agents tour. It lives in the agent panel: the selector and composer are
 * both panel controls, so the tour starts once the panel is opened with at
 * least one agent available. Step three is deliberately centered — it explains
 * the toolkit, which has no single control to point at.
 */
export const agentsTour: TourDefinition = {
  id: 'agents',
  label: 'Agents',
  requiresAgents: true,
  steps: [
    { id: 'agents-select', anchor: TOUR_ANCHOR.agents.selector, title: "Your org's agent", body: 'Each agent carries its own model, instructions, skills, and tools. Pick one to open a session.', advanceOn: 'session.created' },
    { id: 'agents-composer', anchor: TOUR_ANCHOR.agents.composer, title: 'It works in your notebook', body: 'Ask in plain language. The agent sees the notebook you have open — reading cells, writing SQL, adding charts.' },
    { id: 'agents-toolkit', title: 'What this agent carries', body: 'The tools depend on how your org configured this agent — cells, SQL, charts, dashboards, permissions, schedules, and search are the vocabulary. The exact set is on the Agents page.' },
    { id: 'agents-skills', anchor: TOUR_ANCHOR.agents.composer, title: 'Skills are the playbook', body: "Skills carry your team's method — a prompt and rules attached to an agent. Type /skills to list them, /skill:<name> to run one.", advanceOn: 'slash.opened' },
    { id: 'agents-controls', anchor: TOUR_ANCHOR.agents.controls, title: 'You stay in control', body: 'Changes to your notebook ask first — you see a diff before an edit lands. Auto-Approve skips it. The meter shows what the session costs.' },
    { id: 'agents-sessions', anchor: TOUR_ANCHOR.agents.sessionActions, title: 'Sessions are shareable', body: 'Resume any conversation, or share it read-only with teammates or anyone who can view the notebook.', primaryLabel: 'Done' },
  ],
}
