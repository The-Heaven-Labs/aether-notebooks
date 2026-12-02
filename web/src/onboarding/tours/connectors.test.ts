import { describe, expect, it } from 'vitest'
import { TOUR_ANCHOR } from '../anchors'
import { connectorsTour } from './connectors'

const CONNECTOR_ANCHORS = Object.values(TOUR_ANCHOR.connectors)

describe('connectors tour', () => {
  it('covers the Connectors story in four steps', () => {
    expect(connectorsTour.id).toBe('connectors')
    expect(connectorsTour.steps).toHaveLength(4)
  })

  it('walks the steps in order', () => {
    expect(connectorsTour.steps.map(step => step.id)).toEqual([
      'connectors-list',
      'connectors-create',
      'connectors-actions',
      'connectors-sample',
    ])
    expect(connectorsTour.steps.map(step => step.title)).toEqual([
      'Connectors are your data',
      'Add one',
      'Test, edit, permissions',
      'No data yet?',
    ])
  })

  it('anchors every step on a declared connectors anchor', () => {
    for (const step of connectorsTour.steps) {
      expect(step.anchor, step.id).toBeDefined()
      expect(CONNECTOR_ANCHORS, step.id).toContain(step.anchor)
    }
  })
})
