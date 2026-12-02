import { describe, expect, it } from 'vitest'
import { TOUR_ANCHOR } from '../anchors'
import { sharingTour } from './sharing'

const SHARING_ANCHORS = Object.values(TOUR_ANCHOR.sharing)

describe('sharing tour', () => {
  it('covers the Sharing story in four steps', () => {
    expect(sharingTour.id).toBe('sharing')
    expect(sharingTour.steps).toHaveLength(4)
  })

  it('walks the steps in order', () => {
    expect(sharingTour.steps.map(step => step.id)).toEqual([
      'sharing-access',
      'sharing-subjects',
      'sharing-actions',
      'sharing-pending',
    ])
    expect(sharingTour.steps.map(step => step.title)).toEqual([
      'Access is explicit',
      'People, groups, everyone',
      'The smallest grant that works',
      'Invite before they arrive',
    ])
  })

  it('anchors every step on a declared sharing anchor', () => {
    for (const step of sharingTour.steps) {
      expect(step.anchor, step.id).toBeDefined()
      expect(SHARING_ANCHORS, step.id).toContain(step.anchor)
    }
  })
})
