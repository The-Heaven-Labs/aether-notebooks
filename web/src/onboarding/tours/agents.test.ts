import { describe, expect, it } from 'vitest'
import { TOUR_ANCHOR } from '../anchors'
import { agentsTour } from './agents'

const AGENT_ANCHORS = Object.values(TOUR_ANCHOR.agents)

describe('agents tour', () => {
  it('covers the Agents story in six steps', () => {
    expect(agentsTour.id).toBe('agents')
    expect(agentsTour.label).toBe('Agents')
    expect(agentsTour.steps).toHaveLength(6)
  })

  it('requires at least one configured agent', () => {
    expect(agentsTour.requiresAgents).toBe(true)
  })

  it('walks the steps in order', () => {
    expect(agentsTour.steps.map(step => step.id)).toEqual([
      'agents-select',
      'agents-composer',
      'agents-toolkit',
      'agents-skills',
      'agents-controls',
      'agents-sessions',
    ])
    expect(agentsTour.steps.map(step => step.title)).toEqual([
      "Your org's agent",
      'It works in your notebook',
      'What this agent carries',
      'Skills are the playbook',
      'You stay in control',
      'Sessions are shareable',
    ])
  })

  it('anchors every step but the centered toolkit card on a declared agent anchor', () => {
    for (const step of agentsTour.steps) {
      if (step.id === 'agents-toolkit') {
        expect(step.anchor, step.id).toBeUndefined()
        continue
      }
      expect(step.anchor, step.id).toBeDefined()
      expect(AGENT_ANCHORS, step.id).toContain(step.anchor)
    }
  })

  it('advances on the two in-panel events', () => {
    expect(agentsTour.steps[0].advanceOn).toBe('session.created')
    expect(agentsTour.steps[3].advanceOn).toBe('slash.opened')
    expect(agentsTour.steps.filter(step => step.advanceOn)).toHaveLength(2)
  })
})
