import { describe, expect, it } from 'vitest'
import { TOUR_ANCHOR } from '../anchors'
import { dashboardsTour } from './dashboards'

const DASHBOARD_ANCHORS = Object.values(TOUR_ANCHOR.dashboards)

describe('dashboards tour', () => {
  it('covers the editor story in four steps', () => {
    expect(dashboardsTour.id).toBe('dashboards')
    expect(dashboardsTour.steps).toHaveLength(4)
  })

  it('walks the steps in order', () => {
    expect(dashboardsTour.steps.map(step => step.id)).toEqual([
      'dashboards-widgets',
      'dashboards-add',
      'dashboards-variables',
      'dashboards-publish',
    ])
    expect(dashboardsTour.steps.map(step => step.title)).toEqual([
      'Dashboards publish what notebooks find',
      'Add a widget',
      'One filter, every widget',
      'Draft, then publish',
    ])
  })

  it('anchors every step on a declared dashboards anchor', () => {
    for (const step of dashboardsTour.steps) {
      expect(step.anchor, step.id).toBeDefined()
      expect(DASHBOARD_ANCHORS, step.id).toContain(step.anchor)
    }
  })
})
