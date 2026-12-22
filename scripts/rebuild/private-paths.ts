// Real papers and closed books must never sit inside this public repository, nor their results.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** The real location of a path, following links; parts that do not exist yet are kept as typed. */
export function realLocation(path: string): string {
  let p = resolve(path)
  const rest: string[] = []
  while (!existsSync(p)) {
    // A link to somewhere that does not exist yet would hide where files end up.
    try { if (lstatSync(p).isSymbolicLink()) throw new Error(`${path} goes through a broken link`) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    rest.unshift(basename(p))
    const up = dirname(p)
    if (up === p) break
    p = up
  }
  return join(realpathSync(p), ...rest)
}

export const isInside = (child: string, parent: string) => { const r = relative(parent, child); return r === '' || (!r.startsWith('..') && !isAbsolute(r)) }

/** The shared .git directory above a path: the same one for every worktree of a repository. */
function gitDirectory(path: string): string | null {
  for (let p = path; ; p = dirname(p)) {
    const dot = join(p, '.git')
    if (existsSync(dot)) {
      if (lstatSync(dot).isDirectory()) return realpathSync(dot)
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))
      if (!m) return realpathSync(dot)
      const dir = resolve(p, m[1].trim())
      const common = join(dir, 'commondir')
      return realpathSync(existsSync(common) ? resolve(dir, readFileSync(common, 'utf8').trim()) : dir)
    }
    if (dirname(p) === p) return null
  }
}

/** Refuses a directory inside this repository, or inside any other copy (worktree) of it. */
export function requireOutsideRepository(path: string, what: string, codeAt = HERE): string {
  const real = realLocation(path)
  const root = realpathSync(resolve(codeAt, '../..'))
  const [mine, theirs] = [gitDirectory(root), gitDirectory(real)]
  if (isInside(real, root) || (mine !== null && mine === theirs)) {
    throw new Error(`the ${what} folder (${path}) is inside this public repository; use a private folder outside it`)
  }
  return real
}

export function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`)
  if (i < 0) return undefined
  const v = args[i + 1]
  if (v === undefined || v.startsWith('--')) throw new Error(`--${name} needs a value`)
  return v
}
