import { describe, expect, it } from 'vitest'
import { resolveInitialHomeFolder } from './homeFolder'

const HOMES = [
  { id: 'home-a', owner_id: 'user-a' },
  { id: 'home-b', owner_id: 'user-b' },
]

describe('resolveInitialHomeFolder', () => {
  it('returns the signed-in user’s home once the listing has loaded', () => {
    expect(resolveInitialHomeFolder({ folderID: null, favoritesOnly: false, homeFolders: HOMES, userID: 'user-b' }))
      .toBe('home-b')
  })

  it('waits for the home listing instead of giving up on the first render', () => {
    // The bug in #315: the effect ran before /api/v1/home resolved and never
    // retried, so a cold login stayed at the filesystem root.
    expect(resolveInitialHomeFolder({ folderID: null, favoritesOnly: false, homeFolders: undefined, userID: 'user-a' }))
      .toBeUndefined()
  })

  it('waits for the user before picking a folder', () => {
    expect(resolveInitialHomeFolder({ folderID: null, favoritesOnly: false, homeFolders: HOMES, userID: undefined }))
      .toBeUndefined()
  })

  it('never overrides an explicit folder or the favorites view', () => {
    expect(resolveInitialHomeFolder({ folderID: 'some-folder', favoritesOnly: false, homeFolders: HOMES, userID: 'user-a' }))
      .toBeNull()
    expect(resolveInitialHomeFolder({ folderID: null, favoritesOnly: true, homeFolders: HOMES, userID: 'user-a' }))
      .toBeNull()
  })

  it('settles on no redirect when the user has no home folder', () => {
    expect(resolveInitialHomeFolder({ folderID: null, favoritesOnly: false, homeFolders: HOMES, userID: 'user-c' }))
      .toBeNull()
    expect(resolveInitialHomeFolder({ folderID: null, favoritesOnly: false, homeFolders: [], userID: 'user-a' }))
      .toBeNull()
  })
})
