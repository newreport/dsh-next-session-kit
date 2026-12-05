// dsh-next-session-kit — host dependency loading (node half).
//
// Bare `import '@deepseek-ai/...'` from this plugin is NOT usable: those packages
// are never installed beside a desktop profile (`autoInstallPeers: false`), which
// is exactly the failure `dsh-bili-scroll` documented (`lib/hostdeps.mjs` header:
// "warning: 1 entry did not activate … failed to import"). So this module loads
// the HOST's own copies through `file://` URLs, resolved from the filesystem up
// front, and only falls back to a plain dynamic `import()` when nothing on disk
// matches. There is no top-level bare import anywhere in this plugin's host half.
//
// The one difference from the bili-scroll loader is the entry resolver: DSH's
// packages ship SUBPATH exports, and the one this plugin needs most is
// `@deepseek-ai/dsh-session/fork` — its package.json `exports` is a subpath map
// (`"./fork": { "types": …, "default": "./lib/types/fork.js" }`), so resolving
// `exports['.']` (what the older loader did) can never find it. `resolveEntryUrl`
// therefore implements the parts of Node's `exports` algorithm we actually meet:
//
//   * `exports` as a string                → the "." entry only
//   * `exports` as a conditions object     → the "." entry only (`{ import | node | default | require }`)
//   * `exports` as a subpath map           → exact key first, then one `*` pattern key
//   * no `exports`                         → `module`, then `main` (for "." only)
//
// A loaded copy is a SECOND module instance, separate from the host's own (the
// ESM cache is per resolved URL). That is safe for everything this plugin takes
// through it: `@deepseek-ai/dsh-brand`'s `brandString` is a compile-time-only
// brand (`dsh-brand/src/index.ts`: "keeps no runtime identity … independently
// installed copies produce interchangeable values" — the function returns its
// argument unchanged), and `@deepseek-ai/dsh-session`'s `SessionLogOffset` only
// validates the number and applies that same brand (`dsh-session/src/types.ts`),
// so the host sees a plain non-negative safe integer either way. `buildForkSeed`
// is pure, and `installModelSelection` is a ctx-based helper. Nothing here is
// compared by identity across the two instances.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** This plugin's own package root, derived from module location (never from cwd). */
const SELF_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Export-condition keys tried inside one exports target, in preference order.
 * `types` is deliberately absent: it resolves to a `.d.ts` file, which is not
 * importable. The list is scanned in this order rather than in package-key order
 * so a CJS-first `{ require, import }` object still yields its ESM entry.
 */
const CONDITIONS = Object.freeze(['import', 'node', 'default', 'require'])

/**
 * Places that may hold the host's `@deepseek-ai` scope directory, most likely
 * first. Nothing is assumed about a particular machine: missing directories
 * simply contribute nothing.
 * @returns {string[]} candidate scope directories (may not exist).
 */
export function candidateRoots() {
  const out = []
  const push = (path) => {
    if (typeof path === 'string' && path.length > 0 && !out.includes(path)) out.push(path)
  }

  // 1. An explicit override, for deployments and for support instructions.
  push(process.env.DSH_HOST_MODULES)

  // 2. The global npm tree, with `dsh`'s own nested tree first: that is the
  //    layout the CLI install produces (`<npm>/@deepseek-ai/dsh/node_modules/…`).
  const appdata = process.env.APPDATA
  if (appdata) {
    const npm = join(appdata, 'npm', 'node_modules')
    push(join(npm, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
    push(join(npm, '@deepseek-ai'))
    // Sibling app shells (dsh-desktop, dsh-next, …) each carry their own tree.
    try {
      for (const name of readdirSync(join(npm, '@deepseek-ai'))) {
        push(join(npm, '@deepseek-ai', name, 'node_modules', '@deepseek-ai'))
      }
    } catch {
      // No global npm scope on this machine: nothing to add.
    }
  }

  // 3. The Electron desktop bundle. `resourcesPath` only exists inside Electron;
  //    the unpacked tree is a real directory, the asar one is readable there
  //    because Electron patches `fs` (and its ESM loader understands asar paths).
  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources.length > 0) {
    push(join(resources, 'app.asar.unpacked', 'node_modules', '@deepseek-ai'))
    push(join(resources, 'app.asar', 'node_modules', '@deepseek-ai'))
    push(join(resources, 'app', 'node_modules', '@deepseek-ai'))
  }

  // 4. Unix global trees.
  push('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai')
  push('/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai')
  push('/usr/local/lib/node_modules/@deepseek-ai')
  push('/usr/lib/node_modules/@deepseek-ai')

  // 5. Profile trees: on some machines another plugin hoisted these packages to
  //    the profile root, which is the one place a profile's own entries resolve.
  const dshHome = process.env.DSH_HOME
  const profiles = join(typeof dshHome === 'string' && dshHome.length > 0 ? dshHome : join(homedir(), '.dsh'), 'profiles')
  try {
    for (const profile of readdirSync(profiles)) {
      if (profile === 'node_modules') continue
      const candidate = join(profiles, profile, 'node_modules', '@deepseek-ai')
      if (existsSync(candidate)) push(candidate)
    }
  } catch {
    // No DSH home yet (first run): nothing to add.
  }

  // 6. This plugin's own tree, last: the host's copy is always preferable.
  push(join(SELF_ROOT, 'node_modules', '@deepseek-ai'))
  return out
}

/**
 * Split a specifier into its package name and exports subpath.
 * @param {string} specifier - e.g. `'@deepseek-ai/dsh-session/fork'` or `'zod'`.
 * @returns {{ packageName: string, subpath: string }} `subpath` is `'.'` or `'./…'`.
 * @throws {TypeError} when the specifier is not a usable package specifier.
 */
export function splitSpecifier(specifier) {
  if (typeof specifier !== 'string' || specifier.length === 0) {
    throw new TypeError('specifier must be a non-empty string')
  }
  const parts = specifier.split('/')
  if (parts.at(-1) === '') throw new TypeError(`not a package specifier: "${specifier}"`)
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || parts[0].length < 2) throw new TypeError(`not a package specifier: "${specifier}"`)
    return {
      packageName: `${parts[0]}/${parts[1]}`,
      subpath: parts.length === 2 ? '.' : `./${parts.slice(2).join('/')}`,
    }
  }
  return {
    packageName: parts[0],
    subpath: parts.length === 1 ? '.' : `./${parts.slice(1).join('/')}`,
  }
}

/**
 * Pick the first importable string out of one `exports` target: a bare string, an
 * array of fallbacks, or a nested condition object (`types` is skipped, since a
 * declaration file is not loadable).
 * @param {unknown} value - an `exports` target.
 * @returns {string|null} the relative file path, or null when nothing matches.
 */
function pickExportTarget(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const hit = pickExportTarget(candidate)
      if (hit !== null) return hit
    }
    return null
  }
  if (value === null || typeof value !== 'object') return null
  for (const condition of CONDITIONS) {
    if (!Object.prototype.hasOwnProperty.call(value, condition)) continue
    const hit = pickExportTarget(value[condition])
    if (hit !== null) return hit
  }
  return null
}

/** Replace every `*` in a string or nested target with one captured segment. */
function substituteStar(value, middle) {
  if (typeof value === 'string') return value.replaceAll('*', middle)
  if (Array.isArray(value)) return value.map((entry) => substituteStar(entry, middle))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const [key, entry] of Object.entries(value)) out[key] = substituteStar(entry, middle)
  return out
}

/**
 * Match one subpath against a subpath map: an exact key first, then the most
 * specific single-`*` pattern key (Node's "longest prefix wins" rule).
 * @param {Record<string, unknown>} map - the `exports` subpath map.
 * @param {string} subpath - `'.'` or `'./…'`.
 * @returns {unknown} the matched target, or `undefined` when no key applies.
 */
function matchSubpathMap(map, subpath) {
  if (Object.prototype.hasOwnProperty.call(map, subpath)) return map[subpath]
  let bestKey
  let bestPrefixLength = -1
  for (const key of Object.keys(map)) {
    const star = key.indexOf('*')
    if (star < 0) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
    if (subpath.length < prefix.length + suffix.length) continue
    if (prefix.length > bestPrefixLength) {
      bestPrefixLength = prefix.length
      bestKey = key
    }
  }
  if (bestKey === undefined) return undefined
  const star = bestKey.indexOf('*')
  const prefix = bestKey.slice(0, star)
  const suffix = bestKey.slice(star + 1)
  return substituteStar(map[bestKey], subpath.slice(prefix.length, subpath.length - suffix.length))
}

/**
 * Resolve one subpath against a package's `exports` field.
 * @param {unknown} exportsField - the parsed `exports` value (may be undefined).
 * @param {string} subpath - `'.'` or `'./…'`.
 * @returns {string|null} the relative file path, or null when the subpath is not exported.
 */
function resolveExports(exportsField, subpath) {
  if (exportsField === undefined || exportsField === null) return null
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    // A string or array is shorthand for the "." entry.
    return subpath === '.' ? pickExportTarget(exportsField) : null
  }
  if (typeof exportsField !== 'object') return null
  const keys = Object.keys(exportsField)
  const isSubpathMap = keys.some((key) => key.startsWith('.') || key.startsWith('#'))
  if (!isSubpathMap) return subpath === '.' ? pickExportTarget(exportsField) : null
  const matched = matchSubpathMap(exportsField, subpath)
  return matched === undefined ? null : pickExportTarget(matched)
}

/**
 * The directories to try for one package inside one root. A root may be a
 * `node_modules` directory (packages sit under the scope) or the scope directory
 * itself — the convention `dsh-bili-scroll`'s loader uses — so both are tried,
 * and neither is guessed: a package counts only when its `package.json` exists.
 * @param {string} root - the candidate root.
 * @param {string} packageName - `'@scope/name'` or `'name'`.
 * @returns {string[]} package directories to try, most likely first.
 */
function packageDirs(root, packageName) {
  const parts = packageName.split('/')
  const first = join(root, ...parts)
  if (!packageName.startsWith('@') || parts.length !== 2) return [first]
  const second = join(root, parts[1])
  return second === first ? [first] : [first, second]
}

/**
 * Find the file URL to import for one specifier inside one root.
 * @param {string} root - a root that holds the package (see {@link packageDirs}).
 * @param {string} specifier - `'@deepseek-ai/dsh-session/fork'`, `'zod'`, `'zod/v4'`, …
 * @returns {string|null} a `file://` URL, or null when this root cannot serve it.
 */
export function resolveEntryUrl(root, specifier) {
  let split
  try {
    split = splitSpecifier(specifier)
  } catch {
    return null
  }
  if (typeof root !== 'string' || root.length === 0) return null
  for (const dir of packageDirs(root, split.packageName)) {
    const url = entryUrlIn(dir, split.subpath)
    if (url !== null) return url
  }
  return null
}

/**
 * Resolve one package directory's entry for one subpath.
 * @param {string} dir - the package directory.
 * @param {string} subpath - `'.'` or `'./…'`.
 * @returns {string|null} the `file://` URL, or null.
 */
function entryUrlIn(dir, subpath) {
  let pkg
  try {
    pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch {
    // Missing or unparsable package.json: this root does not serve the package.
    return null
  }
  let target = resolveExports(pkg.exports, subpath)
  if (target === null && subpath === '.') {
    // Legacy layout: no exports map for the root entry.
    if (typeof pkg.module === 'string') target = pkg.module
    else if (typeof pkg.main === 'string') target = pkg.main
  }
  if (typeof target !== 'string' || target.length === 0) return null
  const file = join(dir, target.replace(/^\.\//, ''))
  return existsSync(file) ? pathToFileURL(file).href : null
}

/** One resolved load: the module (or null) and a human-readable provenance note. */
const hostModuleCache = new Map()

/** Describe one load failure compactly for the notes array. */
function shortReason(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = typeof error?.message === 'string' ? error.message : String(error)
  return `${code === '' ? 'ERR' : code} ${message}`.slice(0, 160)
}

/** Render a file URL as a path (for notes only). */
function urlToPath(url) {
  try {
    return fileURLToPath(url)
  } catch {
    return url
  }
}

/**
 * Load one host package by file URL, trying every candidate tree and only then a
 * plain bare `import()`. The result — including a failure — is cached, so a
 * repeated lookup costs one map read and never re-reads package.json files.
 * @param {string} specifier - a bare package specifier, optionally with a subpath.
 * @returns {Promise<{ module: any|null, note: string }>} the module (null on failure) and provenance.
 */
export async function loadHostModule(specifier) {
  const cached = hostModuleCache.get(specifier)
  if (cached !== undefined) return cached
  const result = await resolveHostModule(specifier)
  hostModuleCache.set(specifier, result)
  return result
}

/** The uncached body of {@link loadHostModule}. */
async function resolveHostModule(specifier) {
  const failures = []
  for (const root of candidateRoots()) {
    const url = resolveEntryUrl(root, specifier)
    if (url === null) continue
    try {
      const module = await import(url)
      return { module, note: `${specifier}: loaded from the host tree (${urlToPath(url)})` }
    } catch (error) {
      failures.push(`${shortReason(error)} @ ${root}`)
    }
  }
  // Last resort: normal resolution, which only works where the package really is
  // installed next to this plugin (a web profile that hoisted it, for example).
  try {
    const module = await import(specifier)
    return { module, note: `${specifier}: loaded through bare resolution` }
  } catch (error) {
    failures.push(`bare ${shortReason(error)}`)
  }
  return {
    module: null,
    note: `${specifier}: not loadable (${failures.slice(0, 4).join('; ')})`,
  }
}

/**
 * Load several host packages at once.
 * @param {string|string[]} names - bare package specifiers (subpaths allowed).
 * @returns {Promise<Record<string, any|null> & { notes: string[] }>} one entry per
 *   specifier (`null` when it could not be loaded) plus the provenance notes.
 */
export async function loadHostModules(names) {
  const list = typeof names === 'string' ? [names] : Array.from(names ?? [])
  const out = {}
  const notes = []
  for (const specifier of list) {
    const { module, note } = await loadHostModule(specifier)
    out[specifier] = module ?? null
    if (note.length > 0) notes.push(note)
  }
  out.notes = notes
  return out
}

/** Drop every cached load. Diagnostics and tests only; a live host never needs it. */
export function clearHostModuleCache() {
  hostModuleCache.clear()
}
