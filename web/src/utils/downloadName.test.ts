import { describe, expect, it } from 'vitest'
import { queryResultsFilename } from './downloadName'

describe('queryResultsFilename', () => {
  it('stamps the export with a sortable local timestamp (#283)', () => {
    const at = new Date(2026, 11, 1, 9, 5, 7) // 2026-12-01 09:05:07 local
    expect(queryResultsFilename('csv', at)).toBe('query-results-20261201-090507.csv')
    expect(queryResultsFilename('json', at)).toBe('query-results-20261201-090507.json')
  })

  it('produces a distinct name for each run', () => {
    const first = queryResultsFilename('csv', new Date(2026, 0, 1, 0, 0, 0))
    const second = queryResultsFilename('csv', new Date(2026, 0, 1, 0, 0, 1))
    expect(first).not.toBe(second)
  })
})
