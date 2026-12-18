import { isAbsolute, relative, sep } from 'node:path'

/** Whether `path` is `root` or inside it. */
export function withinProject(root: string, path: string) {
  const displacement = relative(root, path)
  return !isAbsolute(displacement) && displacement !== '..' && !displacement.startsWith(`..${sep}`)
}
