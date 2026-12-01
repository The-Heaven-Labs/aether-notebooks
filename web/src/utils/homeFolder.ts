export interface HomeFolderCandidate {
  id: string
  owner_id: string
}

export interface InitialHomeFolderArgs {
  /** Explicit `?folder=` in the URL, if any. */
  folderID: string | null
  /** The favorites view is folder-independent and must not be rewritten. */
  favoritesOnly: boolean
  /** Result of `GET /api/v1/home`; undefined while it is still loading. */
  homeFolders: HomeFolderCandidate[] | undefined
  /** Signed-in user id; undefined until the session user resolves. */
  userID: string | undefined
}

/**
 * Decides whether the files page should rewrite the URL to the signed-in
 * user's home folder. Returns `undefined` while the inputs are still loading,
 * `null` when no redirect should happen, and the folder id to open otherwise.
 *
 * #315: the page used to consume its one-shot "initial load" flag on mount,
 * before `/api/v1/home` resolved, so a cold login stayed at the org root.
 */
export function resolveInitialHomeFolder({
  folderID,
  favoritesOnly,
  homeFolders,
  userID,
}: InitialHomeFolderArgs): string | null | undefined {
  if (folderID || favoritesOnly) return null
  if (!homeFolders || !userID) return undefined
  return homeFolders.find((folder) => folder.owner_id === userID)?.id ?? null
}
