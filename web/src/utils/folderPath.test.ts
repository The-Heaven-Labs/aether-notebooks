import { describe, expect, it } from 'vitest'
import { formatFolderPath } from './folderPath'

describe('formatFolderPath', () => {
  it('translates the ancestor chain into a readable path', () => {
    expect(formatFolderPath([{ name: 'nova@heaven-labs.com' }, { name: 'Analysis' }]))
      .toBe('Files / nova@heaven-labs.com / Analysis')
  })

  it('is just Files at the org root', () => {
    expect(formatFolderPath([])).toBe('Files')
  })
})
