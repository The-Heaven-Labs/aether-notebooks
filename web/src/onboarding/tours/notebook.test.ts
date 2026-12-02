import { describe, expect, it } from 'vitest'
import { TOUR_ANCHOR } from '../anchors'
import { notebookTour } from './notebook'

const NOTEBOOK_ANCHORS = Object.values(TOUR_ANCHOR.notebook)

describe('notebook tour', () => {
  it('covers the notebook story in seven steps', () => {
    expect(notebookTour.id).toBe('notebook')
    expect(notebookTour.steps).toHaveLength(7)
  })

  it('walks the steps in order', () => {
    expect(notebookTour.steps.map(step => step.id)).toEqual([
      'notebook-frame',
      'notebook-run',
      'notebook-output',
      'notebook-add',
      'notebook-connector',
      'notebook-chart',
      'notebook-share',
    ])
    expect(notebookTour.steps.map(step => step.title)).toEqual([
      'A notebook is a document you run',
      'Run this cell',
      'The answer is a table',
      'Add your own cell',
      'Where the data comes from',
      'Turn the answer into a chart',
      'Notebooks are for teams',
    ])
  })

  it('advances on the real app events for run, add, and chart', () => {
    expect(notebookTour.steps.map(step => step.advanceOn)).toEqual([
      undefined,
      'cell.run',
      undefined,
      'cell.added',
      undefined,
      'cell.view.changed',
      undefined,
    ])
  })

  it('only offers "Do it for me" on the event steps', () => {
    expect(notebookTour.steps.map(step => step.clickToAdvance ?? false)).toEqual([
      false,
      true,
      false,
      true,
      false,
      true,
      false,
    ])
  })

  it('anchors every step on a declared notebook anchor', () => {
    for (const step of notebookTour.steps) {
      expect(step.anchor, step.id).toBeDefined()
      expect(NOTEBOOK_ANCHORS, step.id).toContain(step.anchor)
    }
  })
})
