import type { TourDefinition } from '../types'
import { notebookTour } from './notebook'

/**
 * Temporary registry so the tour state machine has tours to exercise.
 * Task 14 replaces the files tour with the real, anchored one; Task 15
 * replaces the connectors tour.
 */
export const TOURS: TourDefinition[] = [
  notebookTour,
  {
    id: 'files',
    label: 'Files & folders',
    steps: [
      {
        id: 'files-1',
        title: 'Everything starts here',
        body: 'Files holds notebooks, dashboards, and folders.',
      },
      {
        id: 'files-2',
        title: 'Create from here',
        body: 'New notebook, new dashboard, new folder.',
      },
    ],
  },
  {
    id: 'connectors',
    label: 'Connectors',
    steps: [
      {
        id: 'connectors-1',
        title: 'Connect your data',
        body: 'Connectors hold the credentials queries run against.',
      },
    ],
  },
]
