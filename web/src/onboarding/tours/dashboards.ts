import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

/**
 * The Dashboards tour. The first two steps anchor on the catalog; the rest
 * live in the editor, so the provider keeps the tour active across the route
 * change and renders them as centered cards until a dashboard is opened.
 */
export const dashboardsTour: TourDefinition = {
  id: 'dashboards',
  label: 'Dashboards',
  steps: [
    { id: 'dashboards-list', anchor: TOUR_ANCHOR.dashboards.list, title: 'Dashboards publish what notebooks find', body: 'A dashboard is a page of widgets: charts, tables, metrics, text, or a custom panel.' },
    { id: 'dashboards-create', anchor: TOUR_ANCHOR.dashboards.create, title: 'Start a draft', body: 'Create one, then add widgets from a notebook cell or a query of its own.' },
    { id: 'dashboards-widgets', anchor: TOUR_ANCHOR.dashboards.widgets, title: 'The widget vocabulary', body: 'Chart, table, metric, text, HTML panel, custom component. Each one reads a query — none of them stores a screenshot.' },
    { id: 'dashboards-variables', anchor: TOUR_ANCHOR.dashboards.variables, title: 'One filter, every widget', body: 'Variables interpolate server-side, so a filter means the same number everywhere.' },
    { id: 'dashboards-publish', anchor: TOUR_ANCHOR.dashboards.publish, title: 'Draft, then publish', body: 'Publish freezes a version. Viewers see the latest published one; you keep editing the draft. Restore any version.' },
  ],
}
