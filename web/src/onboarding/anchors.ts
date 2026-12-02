/**
 * The single source for data-tour values. Components import these constants
 * and tour definitions reference the same ones, so renaming an anchor breaks
 * compilation instead of silently disabling a step.
 */
export const TOUR_ANCHOR = {
  notebook: {
    firstCell: 'notebook.cell',
    run: 'cell.run',
    output: 'cell.output',
    addCell: 'notebook.addCell',
    connector: 'notebook.connector',
    viewToggle: 'cell.viewToggle',
    share: 'notebook.share',
  },
  files: {
    sidebar: 'sidebar.files',
    toolbar: 'files.toolbar',
    search: 'topbar.search',
    row: 'files.row',
  },
  connectors: {
    list: 'connectors.list',
    create: 'connectors.new',
    actions: 'connectors.rowActions',
    sample: 'connectors.sample',
  },
  dashboards: {
    list: 'dashboards.list',
    create: 'dashboards.new',
    widgets: 'dashboard.widgets',
    addWidget: 'dashboard.addWidget',
    variables: 'dashboard.variables',
    publish: 'dashboard.publish',
  },
  sharing: {
    panel: 'share.open',
    subjects: 'share.subjects',
    actions: 'share.actions',
    pending: 'share.pending',
  },
  agents: {
    selector: 'agent.selector',
    composer: 'agent.composer',
    controls: 'agent.controls',
    sessionActions: 'agent.sessionActions',
  },
} as const

export type TourAnchor = {
  [G in keyof typeof TOUR_ANCHOR]: (typeof TOUR_ANCHOR)[G][keyof (typeof TOUR_ANCHOR)[G]]
}[keyof typeof TOUR_ANCHOR]
