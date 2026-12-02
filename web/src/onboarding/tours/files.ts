import { TOUR_ANCHOR } from '../anchors'
import type { TourDefinition } from '../types'

/**
 * The Files tour. Every step points at a real control on the listing page, so
 * the user learns where work starts, where it is created, how to find it, and
 * that a row behaves the same for every resource type.
 */
export const filesTour: TourDefinition = {
  id: 'files',
  label: 'Files',
  steps: [
    { id: 'files-home', anchor: TOUR_ANCHOR.files.sidebar, title: 'Everything starts here', body: 'Files holds notebooks, dashboards, and folders. Your home folder is yours; team folders are shared.' },
    { id: 'files-create', anchor: TOUR_ANCHOR.files.toolbar, title: 'Create from here', body: 'New notebook, new dashboard, new folder. A notebook opens in the editor; a dashboard opens in the builder.' },
    { id: 'files-search', anchor: TOUR_ANCHOR.files.search, title: 'Find anything', body: '⌘K searches titles and SQL across the org and jumps straight to the result.' },
    { id: 'files-row', anchor: TOUR_ANCHOR.files.row, title: 'The same actions everywhere', body: 'Open, favorite, share, move, or delete. Every resource behaves the same way.' },
  ],
}
