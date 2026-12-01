const pad = (n: number) => String(n).padStart(2, '0')

/**
 * Filename for a cell-output export. Includes a sortable local timestamp so
 * repeated downloads never collide and the file says when it was taken (#283).
 */
export function queryResultsFilename(ext: 'csv' | 'json', at: Date = new Date()): string {
  return `query-results-${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}.${ext}`
}
