// Folder selections (webkitdirectory FileList) for the folder uploaders.

export type FolderFile = { file: File; relativePath: string }

/**
 * Splits a folder selection into files with the given extension, sorted by relative path
 * (numbers in natural order), and everything else, reported as ignored.
 */
export function listFilesWithExtension(
  files: Iterable<File>,
  extension: string,
): { matched: FolderFile[]; ignored: string[] } {
  const matched: FolderFile[] = []
  const ignored: string[] = []
  const ext = extension.toLowerCase()
  for (const file of files) {
    const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    if (file.name.toLowerCase().endsWith(ext)) matched.push({ file, relativePath })
    else ignored.push(relativePath)
  }
  matched.sort((a, b) => a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true }))
  ignored.sort()
  return { matched, ignored }
}
