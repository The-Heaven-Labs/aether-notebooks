import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

/**
 * The first-run notebook tour. Three steps advance on a real app event
 * (`cell.run`, `cell.added`, `cell.view.changed`) so the user performs the
 * action instead of reading about it; those steps also opt in to
 * "Do it for me", which clicks the anchored control.
 */
export const notebookTour: TourDefinition = {
  id: 'notebook',
  label: 'Notebook',
  steps: [
    {
      id: 'notebook-frame',
      anchor: TOUR_ANCHOR.notebook.firstCell,
      title: 'A notebook is a document you run',
      body: 'Each block is a cell. Text explains; SQL asks. Run them in order and the answers stay in the page.',
    },
    {
      id: 'notebook-run',
      anchor: TOUR_ANCHOR.notebook.run,
      title: 'Run this cell',
      body: 'This cell asks the sample dataset a question. Press Run — or let me press it for you.',
      advanceOn: 'cell.run',
      clickToAdvance: true,
    },
    {
      id: 'notebook-output',
      anchor: TOUR_ANCHOR.notebook.output,
      title: 'The answer is a table',
      body: 'Rows, columns, timing. Sort by any header; nothing here is a screenshot.',
    },
    {
      id: 'notebook-add',
      anchor: TOUR_ANCHOR.notebook.addCell,
      title: 'Add your own cell',
      body: 'Add a code cell and ask a different question. Not sure how? The agent can write it for you.',
      advanceOn: 'cell.added',
      clickToAdvance: true,
    },
    {
      id: 'notebook-connector',
      anchor: TOUR_ANCHOR.notebook.connector,
      title: 'Where the data comes from',
      body: "A connector is a database link. This notebook reads the built-in sample data; your team's connectors appear here once an admin adds one.",
    },
    {
      id: 'notebook-chart',
      anchor: TOUR_ANCHOR.notebook.viewToggle,
      title: 'Turn the answer into a chart',
      body: 'Switch the output to Chart. Charts can be pinned to dashboards.',
      advanceOn: 'cell.view.changed',
      clickToAdvance: true,
    },
    {
      id: 'notebook-share',
      anchor: TOUR_ANCHOR.notebook.share,
      title: 'Notebooks are for teams',
      body: 'Share with people, groups, or everyone in the org. ⌘K finds anything later.',
      primaryLabel: 'Done',
      allowAnchorClick: false,
    },
  ],
}
