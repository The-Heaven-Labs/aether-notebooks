import { describe, expect, it } from 'vitest'
import { TOUR_ANCHOR } from '../anchors'
import { filesTour } from './files'

const FILES_ANCHORS = Object.values(TOUR_ANCHOR.files)

describe('files tour', () => {
  it('covers the Files story in four steps', () => {
    expect(filesTour.id).toBe('files')
    expect(filesTour.steps).toHaveLength(4)
  })

  it('walks the steps in order', () => {
    expect(filesTour.steps.map(step => step.id)).toEqual([
      'files-home',
      'files-create',
      'files-search',
      'files-row',
    ])
    expect(filesTour.steps.map(step => step.title)).toEqual([
      'Everything starts here',
      'Create from here',
      'Find anything',
      'The same actions everywhere',
    ])
  })

  it('anchors every step on a declared files anchor', () => {
    for (const step of filesTour.steps) {
      expect(step.anchor, step.id).toBeDefined()
      expect(FILES_ANCHORS, step.id).toContain(step.anchor)
    }
  })
})
