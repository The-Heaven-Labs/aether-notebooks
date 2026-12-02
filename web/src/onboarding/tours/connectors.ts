import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

/**
 * The Connectors tour. It walks the managed list, the create action, a row's
 * controls, and the sample card — the one place the built-in demo lives now
 * that pickers and the table hide it.
 */
export const connectorsTour: TourDefinition = {
  id: 'connectors',
  label: 'Connectors',
  steps: [
    { id: 'connectors-list', anchor: TOUR_ANCHOR.connectors.list, title: 'Connectors are your data', body: 'Each row is a database link — Postgres, ClickHouse, OpenSearch, or Databricks. The status tells you whether it answered last time.' },
    { id: 'connectors-create', anchor: TOUR_ANCHOR.connectors.create, title: 'Add one', body: 'Host, credentials, and a test before saving. Credentials are encrypted at rest. Members see a read-only list; admins create the link.' },
    { id: 'connectors-actions', anchor: TOUR_ANCHOR.connectors.actions, title: 'Test, edit, permissions', body: 'Test writes the health timeline. Permissions decide who may run through it — view alone never executes.' },
    { id: 'connectors-sample', anchor: TOUR_ANCHOR.connectors.sample, title: 'No data yet?', body: 'The sample dataset runs anywhere. Open the sample notebook to try SQL before your own data is connected.' },
  ],
}
