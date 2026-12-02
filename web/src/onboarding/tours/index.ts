import type { TourDefinition } from '../types'
import { agentsTour } from './agents'
import { connectorsTour } from './connectors'
import { dashboardsTour } from './dashboards'
import { filesTour } from './files'
import { notebookTour } from './notebook'
import { sharingTour } from './sharing'

/**
 * The tour catalog. Every tour anchors on controls that exist in the app, so
 * the registry list is the single place Guides and auto-start read from.
 */
export const TOURS: TourDefinition[] = [
  notebookTour,
  filesTour,
  connectorsTour,
  dashboardsTour,
  sharingTour,
  agentsTour,
]
