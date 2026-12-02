import type { TourDefinition } from '../types'
import { filesTour } from './files'
import { notebookTour } from './notebook'

/**
 * Temporary registry so the tour state machine has tours to exercise.
 * Task 15 replaces the connectors tour with the real, anchored one.
 */
export const TOURS: TourDefinition[] = [
  notebookTour,
  filesTour,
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
