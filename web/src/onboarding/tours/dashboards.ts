import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

/**
 * The Dashboards tour runs in the editor, not the catalog. The scrim blocks
 * page navigation, so a tour cannot span the list and a dashboard; the editor
 * is the context where widgets, filters, and publishing mean anything.
 */
export const dashboardsTour: TourDefinition = {
  id: 'dashboards',
  label: 'Dashboards',
  steps: [
    { id: 'dashboards-widgets', anchor: TOUR_ANCHOR.dashboards.widgets, title: 'Dashboards publish what notebooks find', body: 'This sample dashboard is live: a revenue metric, a bar chart by region, and a daily trend — all reading the built-in sample data.' },
    { id: 'dashboards-add', anchor: TOUR_ANCHOR.dashboards.addWidget, title: 'Add a widget', body: 'Chart, table, metric, text, HTML panel, custom component. Each one reads a query — none of them stores a screenshot.' },
    { id: 'dashboards-variables', anchor: TOUR_ANCHOR.dashboards.variables, title: 'One filter, every widget', body: 'Variables interpolate server-side, so a filter means the same number everywhere.' },
    { id: 'dashboards-publish', anchor: TOUR_ANCHOR.dashboards.publish, title: 'Draft, then publish', body: 'Publish freezes a version. Viewers see the latest published one; you keep editing the draft. Restore any version.' },
  ],
}
