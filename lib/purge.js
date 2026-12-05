// dsh-next-session-kit — node half, filesystem core.
//
// Permanently removes ONE session's local footprint: the log directory the
// JSONL persistence backend owns for it, and its projection-cache document.
// Nothing else is touched — not shared attachments, not `cache/request-images`,
// not another session's log or cache, not any other storage unit.
//
// Both on-disk conventions are mirrored from the shipped sources rather than
// guessed:
//
//   <DSH_HOME>/sessions/<projectKey(cwd)>/<encodeSegment(sessionId)>/
//     `@deepseek-ai/dsh-session-persistence-jsonl` `src/format.ts`
//     (`encodeSegment`, `projectKey`); because `projectKey` depends on the
//     session's cwd, this module does not compute it — it scans the project
//     directories under the session root for the child named
//     `encodeSegment(sessionId)`.
//
//   <DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json
//     `@deepseek-ai/dsh-session-projection-cache` `src/spec.ts` (unit
//     `session_projcache`, table `sessions`, `per-record` layout), whose
//     documents are `<root>/<unit name>/<table>/<key>.json` with the RAW key
//     (a per-record key must match `[a-zA-Z0-9_-]+`), plus the
//     `<key>.json.bak.<YYYYMMDDHHmm>` sibling `backupRecord` leaves behind.
//
// This module is pure Node: `node:fs/promises` and `node:path` only, no DSH
// imports, so `test/purge.test.mjs` can drive it against a temp home.
import { readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'

/** Longest session id this route will address (a UUID-shaped id is far shorter). */
export const MAX_SESSION_ID_LENGTH = 256

/** `rm` options: Windows keeps handles briefly, so a busy retry is worthwhile. */
const RM_OPTIONS = Object.freeze({ recursive: true, force: true, maxRetries: 3, retryDelay: 50 })

/**
 * Bad-input rejection from this module: the caller named something that is not
 * a session id. Never thrown for a *missing* session — that is `found: false`.
 */
export class InvalidSessionIdError extends Error {
  /**
   * @param {unknown} sessionId - the rejected value, kept for diagnostics.
   * @param {string} reason - why it was rejected.
   */
  constructor(sessionId, reason) {
    super(`invalid sessionId: ${reason}`)
    /** Stable name for callers that classify by `error.name`. */
    this.name = 'InvalidSessionIdError'
    /** The rejected value exactly as supplied. */
    this.sessionId = sessionId
    /** The human-readable reason. */
    this.reason = reason
  }
}

/**
 * Path-encode one path segment exactly as the JSONL backend does
 * (`format.ts` `encodeSegment`): code units matching `[A-Za-z0-9._-]` stay
 * literal (except `~`, which must be escaped to stay decodable); every other
 * UTF-16 code unit becomes `~` + its 4-digit uppercase hex value. The escape
 * works on code units, so lone surrogates survive; the whole-segment `.` and
 * `..` are special-cased so an otherwise safe segment cannot traverse.
 * @param {string} raw - the raw segment (a session id).
 * @returns {string} the filesystem-safe segment.
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string') throw new TypeError('cannot encode a non-string path segment')
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * This deployment's DSH home: `DSH_HOME`, else `<homedir>/.dsh`.
 * @returns {string} the absolute home directory.
 */
export function defaultDshHome() {
  const configured = process.env.DSH_HOME
  return configured !== undefined && configured !== '' ? configured : join(homedir(), '.dsh')
}

/**
 * Resolve and check a `dshHome` argument.
 * @param {unknown} dshHome - caller-supplied home, or `undefined` for the default.
 * @returns {string} the absolute home directory.
 */
function resolveDshHome(dshHome) {
  const home = dshHome ?? defaultDshHome()
  if (typeof home !== 'string' || home.length === 0) throw new TypeError('dshHome must be a non-empty string')
  return home
}

/**
 * The session root holding one `<projectKey>` directory per project.
 * @param {string} [dshHome] - the DSH home; defaults to {@link defaultDshHome}.
 * @returns {string} the absolute `<DSH_HOME>/sessions` path.
 */
export function sessionRoot(dshHome) {
  return join(resolveDshHome(dshHome), 'sessions')
}

/**
 * The per-record directory of the `session_projcache` storage unit, whose
 * `sessions` table holds one `<sessionId>.json` document per session.
 * @param {string} [dshHome] - the DSH home; defaults to {@link defaultDshHome}.
 * @returns {string} the absolute cache-document directory.
 */
export function projcacheDir(dshHome) {
  return join(resolveDshHome(dshHome), 'storages', 'session_projcache', 'sessions')
}

/**
 * Validate a session id before it is used as a path component. Rejects the
 * shapes that would widen the blast radius of a delete: separators, NUL, and
 * `..` traversal, plus empty/absurdly long/non-string values.
 * @param {unknown} sessionId - the candidate id.
 * @returns {string} the same id, narrowed to a string.
 * @throws {InvalidSessionIdError} when the value is not an acceptable id.
 */
export function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new InvalidSessionIdError(sessionId, 'must be a non-empty string')
  }
  if (sessionId.length > MAX_SESSION_ID_LENGTH) {
    throw new InvalidSessionIdError(sessionId, `must be at most ${MAX_SESSION_ID_LENGTH} characters`)
  }
  if (sessionId.includes('/')) throw new InvalidSessionIdError(sessionId, "must not contain '/'")
  if (sessionId.includes('\\')) throw new InvalidSessionIdError(sessionId, "must not contain '\\\\'")
  if (sessionId.includes('\u0000')) throw new InvalidSessionIdError(sessionId, 'must not contain NUL')
  if (sessionId === '.' || sessionId.includes('..')) {
    throw new InvalidSessionIdError(sessionId, "must not contain '..'")
  }
  return sessionId
}

/** True when the error is a "this path is not there" rejection. */
function isMissing(error) {
  const code = error?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** True when `target` exists and is a directory. */
async function isDirectory(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    // Swallows ENOENT/EACCES/ENOTDIR: none of them is a directory to remove.
    return false
  }
}

/** True when `target` stays strictly inside `root`. */
function isInside(root, target) {
  const rel = relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Every session directory on this machine belonging to one id. Normally one;
 * a project directory copied or moved can leave a second copy, and a purge
 * addresses the id, not one particular project — so all matches are returned.
 * @param {string} home - the DSH home.
 * @param {string} sessionId - the validated session id.
 * @returns {Promise<string[]>} absolute session directories that exist.
 */
async function findSessionDirs(home, sessionId) {
  const root = sessionRoot(home)
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const segment = encodeSegment(sessionId)
  const found = []
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const candidate = join(root, entry.name, segment)
    // Re-readdir names cannot contain separators, and `segment` is escaped, so
    // this is a belt-and-braces bound on a destructive operation.
    if (!isInside(root, candidate)) continue
    if (await isDirectory(candidate)) found.push(candidate)
  }
  return found
}

/**
 * The projection-cache documents that currently exist for one session: the
 * record itself and any `<name>.json.bak.<stamp>` sibling the domain layer
 * moved aside. The key is the raw id — the per-record backend rejects a key
 * outside `[a-zA-Z0-9_-]+`, so an id with other characters simply has no cache.
 * @param {string} [dshHome] - the DSH home; defaults to {@link defaultDshHome}.
 * @param {string} sessionId - the session id.
 * @returns {Promise<string[]>} absolute file paths, the record first.
 * @throws {InvalidSessionIdError} when the id is not acceptable.
 */
export async function projcacheFiles(dshHome, sessionId) {
  const id = assertSessionId(sessionId)
  const dir = projcacheDir(dshHome)
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const record = `${id}.json`
  const backupPrefix = `${record}.bak.`
  const files = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (entry.name === record || entry.name.startsWith(backupPrefix)) files.push(join(dir, entry.name))
  }
  // The live record first, then its backups in name (timestamp) order.
  return files.sort((a, b) => {
    const rankA = a.endsWith(`/${record}`) || a.endsWith(`\\${record}`) ? 0 : 1
    const rankB = b.endsWith(`/${record}`) || b.endsWith(`\\${record}`) ? 0 : 1
    return rankA === rankB ? a.localeCompare(b) : rankA - rankB
  })
}

/**
 * Permanently remove one session's local log directory and projection-cache
 * document(s). Idempotent: a session that is already gone resolves with
 * `found: false` instead of throwing.
 * @param {{ dshHome?: string, sessionId: string }} request - the target.
 * @returns {Promise<{ removedDirs: number, removedFiles: number, found: boolean }>}
 *   how much was actually removed; `found` is false only when nothing existed.
 * @throws {InvalidSessionIdError} when `sessionId` is not acceptable.
 * @throws {TypeError} when `dshHome` is supplied but not a non-empty string.
 */
export async function purgeSession({ dshHome, sessionId } = {}) {
  const id = assertSessionId(sessionId)
  const home = resolveDshHome(dshHome)
  let removedDirs = 0
  for (const directory of await findSessionDirs(home, id)) {
    await rm(directory, RM_OPTIONS)
    removedDirs += 1
  }
  let removedFiles = 0
  for (const file of await projcacheFiles(home, id)) {
    await rm(file, { force: true })
    removedFiles += 1
  }
  return { removedDirs, removedFiles, found: removedDirs > 0 || removedFiles > 0 }
}
