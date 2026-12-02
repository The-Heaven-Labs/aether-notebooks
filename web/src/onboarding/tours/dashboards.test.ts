import { describe, expect, it } from 'vitest'
import { TOUR_ANCHOR } from '../anchors'
import { dashboardsTour } from './dashboards'

const DASHBOARD_ANCHORS = Object.values(TOUR_ANCHOR.dashboards)

describe('dashboards tour', () => {
  it('covers the Dashboards story in five steps', () => {
    expect(dashboardsTour.id).toBe('dashboards')
    expect(dashboardsTour.steps).toHaveLength(5)
  })

  it('walks the steps in order', () => {
    expect(dashboardsTour.steps.map(step => step.id)).toEqual([
      'dashboards-list',
      'dashboards-create',
      'dashboards-widgets',
      'dashboards-variables',
      'dashboards-publish',
    ])
    expect(dashboardsTour.steps.map(step => step.title)).toEqual([
      'Dashboards publish what notebooks find',
      'Start a draft',
      'The widget vocabulary',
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
