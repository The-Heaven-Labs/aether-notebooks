/**
 * Human-readable location for the files view. `ancestors` is root-first and
 * includes the folder itself (the API's `/folders/{id}/ancestors` shape), so
 * the result reads `Files / Home / Subfolder`.
 */
export function formatFolderPath(ancestors: Array<{ name: string }>): string {
  return ['Files', ...ancestors.map((folder) => folder.name)].join(' / ')
}
