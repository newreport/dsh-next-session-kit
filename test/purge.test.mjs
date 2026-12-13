// Tests for the filesystem core (lib/purge.js): the path conventions mirrored
// from DSH, and the blast radius of one purge.
//
// Run with: node --test test/
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  InvalidSessionIdError,
  assertSessionId,
  encodeSegment,
  projcacheDir,
  projcacheFiles,
  purgeSession,
  sessionRoot,
} from '../lib/purge.js'
// The host half is driven against the same fake home: the route's contract is
// its status codes, its ordering (archive before purge), and its broadcast.
import { DELETE_ROUTE, apply, createDeleteHandler } from '../lib/index.js'

/** A UUID-shaped session id, all safe characters (the normal case). */
const TARGET = 'session-1a2b3c4d-1111-2222-3333-444455556666'
/** A sibling session that must survive every purge. */
const SIBLING = 'session-99999999-aaaa-bbbb-cccc-dddddddddddd'

/** Real session-directory names read from C:\Users\admin\.dsh\sessions. */
const REAL_DIRECTORY_NAMES = [
  'session-069f1f3a-7af5-4925-b660-ef19e4a3193e',
  'aa_8453c7958e578122_sess_83B-dCnWPzcBWg',
  '0c4de46d-00d0-4b0e-8c6e-1f343e12ee8a',
]

/** True when the path exists. */
async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    // Swallows ENOENT: an absent path is exactly what this predicate reports.
    return false
  }
}

/** Create one file, making its parent directories. */
async function seed(path, contents = 'seed\n') {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, contents)
}

/**
 * A fake DSH home holding two projects, two sessions, a decoy dir and file for
 * each, plus the shared data a purge must never touch.
 * @param t - the running test (owns cleanup).
 * @returns the temp home path.
 */
async function fakeHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-next-session-kit-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = sessionRoot(home)
  const encTarget = encodeSegment(TARGET)
  // The target in two project buckets: a moved/copied project can leave a second one.
  await seed(join(root, '--proj-a--', encTarget, 'session.v4.jsonl.zstd'), 'target v4\n')
  await seed(join(root, '--proj-a--', encTarget, 'session.v3.jsonl.zstd'), 'target v3\n')
  await seed(join(root, '--proj-a--', encTarget, 'session.migration.abc123.tmp'), 'migrating\n')
  await seed(join(root, '--proj-b--', encTarget, 'session.v4.jsonl.zstd'), 'target v4 (copy)\n')
  // Sibling sessions, and prefix-sharing decoys that only a loose match would hit.
  await seed(join(root, '--proj-a--', encodeSegment(SIBLING), 'session.v4.jsonl.zstd'), 'sibling\n')
  await seed(join(root, '--proj-a--', `${encTarget}-extra`, 'session.v4.jsonl.zstd'), 'decoy dir\n')
  // Projection cache: the record, a backup sibling, and two decoys.
  const cache = projcacheDir(home)
  await seed(join(cache, `${TARGET}.json`), '{"rows":{}}\n')
  await seed(join(cache, `${TARGET}.json.bak.202601010000`), '{"rows":{}}\n')
  await seed(join(cache, `${SIBLING}.json`), '{"rows":{}}\n')
  await seed(join(cache, `${TARGET}-extra.json`), '{}\n')
  await seed(join(cache, `${TARGET}.json.notes`), 'keep\n')
  // Shared data a purge must never touch.
  await seed(join(home, 'attachments', `${TARGET}-blob.bin`), 'attachment\n')
  await seed(join(home, 'cache', 'request-images', `${TARGET}.png`), 'png\n')
  await seed(join(home, 'storages', 'llm-deepseek', 'files-v3.json'), '{}\n')
  return home
}

test('encodeSegment mirrors the JSONL backend escape rule', () => {
  // Whole-segment traversal is escaped rather than kept.
  assert.equal(encodeSegment('.'), '~002E')
  assert.equal(encodeSegment('..'), '~002E~002E')
  // Reserved separator and NUL code units.
  assert.equal(encodeSegment('a/b'), 'a~002Fb')
  assert.equal(encodeSegment('a\\b'), 'a~005Cb')
  assert.equal(encodeSegment('a\u0000b'), 'a~0000b')
  // `~` must be escaped to stay decodable, while the other safe units stay.
  assert.equal(encodeSegment('~'), '~007E')
  assert.equal(encodeSegment('a-b_c.d'), 'a-b_c.d')
  assert.equal(encodeSegment('A Z'), 'A~0020Z')
  // Non-ASCII: one `~XXXX` per UTF-16 code unit.
  assert.equal(encodeSegment('\u00e9'), '~00E9')
  assert.equal(encodeSegment('\u{1F600}'), '~D83D~DE00')
  // Lone surrogates survive, which is why the rule works on code units.
  assert.equal(encodeSegment('\uD800'), '~D800')
})

test('encodeSegment reproduces the real session directory names on this machine', () => {
  for (const name of REAL_DIRECTORY_NAMES) {
    assert.equal(encodeSegment(name), name)
  }
})

test('encodeSegment rejects an empty or non-string segment', () => {
  assert.throws(() => encodeSegment(''), /empty path segment/)
  assert.throws(() => encodeSegment(null), TypeError)
  assert.throws(() => encodeSegment(7), TypeError)
})

test('sessionRoot and projcacheDir follow the verified on-disk layout', () => {
  const home = join(tmpdir(), 'dsh-next-session-kit-layout')
  assert.equal(sessionRoot(home), join(home, 'sessions'))
  assert.equal(projcacheDir(home), join(home, 'storages', 'session_projcache', 'sessions'))
  // DSH_HOME is the default when no explicit home is passed.
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.equal(sessionRoot(), join(home, 'sessions'))
    assert.equal(projcacheDir(), join(home, 'storages', 'session_projcache', 'sessions'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('projcacheFiles lists only one session record and its backups', async (t) => {
  const home = await fakeHome(t)
  const files = await projcacheFiles(home, TARGET)
  assert.equal(files.length, 2)
  assert.equal(files[0], join(projcacheDir(home), `${TARGET}.json`))
  assert.equal(files[1], join(projcacheDir(home), `${TARGET}.json.bak.202601010000`))
  // A session with no cache document lists nothing rather than throwing.
  assert.deepEqual(await projcacheFiles(home, 'session-absent'), [])
})

test('purgeSession removes only the target session and its projection cache', async (t) => {
  const home = await fakeHome(t)
  const encTarget = encodeSegment(TARGET)

  const result = await purgeSession({ dshHome: home, sessionId: TARGET })
  assert.deepEqual(result, { removedDirs: 2, removedFiles: 2, found: true })

  // The target is gone from both project buckets…
  assert.equal(await exists(join(sessionRoot(home), '--proj-a--', encTarget)), false)
  assert.equal(await exists(join(sessionRoot(home), '--proj-b--', encTarget)), false)
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json`)), false)
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json.bak.202601010000`)), false)

  // …its project directory stays (only the session's own child is owned)…
  assert.equal(await exists(join(sessionRoot(home), '--proj-a--')), true)

  // …the sibling session and every decoy survive.
  assert.equal(await exists(join(sessionRoot(home), '--proj-a--', encodeSegment(SIBLING), 'session.v4.jsonl.zstd')), true)
  assert.equal(await exists(join(projcacheDir(home), `${SIBLING}.json`)), true)
  assert.equal(await exists(join(sessionRoot(home), '--proj-a--', `${encTarget}-extra`, 'session.v4.jsonl.zstd')), true)
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}-extra.json`)), true)
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json.notes`)), true)

  // Shared data is untouched.
  assert.equal(await exists(join(home, 'attachments', `${TARGET}-blob.bin`)), true)
  assert.equal(await exists(join(home, 'cache', 'request-images', `${TARGET}.png`)), true)
  assert.equal(await exists(join(home, 'storages', 'llm-deepseek', 'files-v3.json')), true)
})

test('purgeSession is idempotent: a second run reports found:false and removes nothing', async (t) => {
  const home = await fakeHome(t)
  const first = await purgeSession({ dshHome: home, sessionId: TARGET })
  assert.equal(first.found, true)
  const second = await purgeSession({ dshHome: home, sessionId: TARGET })
  assert.deepEqual(second, { removedDirs: 0, removedFiles: 0, found: false })
  // The sibling is still there after both runs.
  assert.equal(await exists(join(projcacheDir(home), `${SIBLING}.json`)), true)
})

test('purgeSession reports found:false when the whole sessions tree is absent', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-next-session-kit-empty-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  assert.deepEqual(
    await purgeSession({ dshHome: home, sessionId: TARGET }),
    { removedDirs: 0, removedFiles: 0, found: false },
  )
})

test('purgeSession rejects unsafe ids without touching the filesystem', async (t) => {
  const home = await fakeHome(t)
  const bad = ['', '../x', 'a/b', 'a\\b', 'a\u0000b', '..', '.', 'x'.repeat(257), null, undefined, 42, {}]
  for (const sessionId of bad) {
    assert.throws(
      () => assertSessionId(sessionId),
      error => error instanceof InvalidSessionIdError && error.name === 'InvalidSessionIdError',
      `assertSessionId should reject ${JSON.stringify(sessionId)}`,
    )
    await assert.rejects(
      purgeSession({ dshHome: home, sessionId }),
      error => error instanceof InvalidSessionIdError,
      `purgeSession should reject ${JSON.stringify(sessionId)}`,
    )
  }
  // A rejected id must not have deleted the target.
  assert.equal(await exists(join(sessionRoot(home), '--proj-a--', encodeSegment(TARGET))), true)
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json`)), true)
})

test('purgeSession refuses a non-string dshHome', async () => {
  await assert.rejects(purgeSession({ dshHome: 42, sessionId: TARGET }), TypeError)
  await assert.rejects(purgeSession({ dshHome: '', sessionId: TARGET }), TypeError)
})

/**
 * Point the host route at a fake home for the duration of one test.
 * @param t - the running test (owns restoration).
 * @param home - the fake DSH home.
 */
function useHome(t, home) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
}

/** One fake HTTP request carrying an optional JSON body. */
function fakeRequest({ method = 'POST', body, headers = {} } = {}) {
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body, 'utf8')
    },
  }
}

/** One fake HTTP response whose completion is awaitable. */
function fakeResponse() {
  let settle
  const done = new Promise((resolve) => { settle = resolve })
  const res = {
    statusCode: 0,
    headers: {},
    text: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = { ...headers }
    },
    end(chunk) {
      if (chunk !== undefined) this.text += String(chunk)
      settle(this)
    },
  }
  return { res, done }
}

/**
 * Activate the host plugin against a fake Cordis context.
 * @param {{ rejection?: 401 | 403, running?: string[], archive?: (id: string) => Promise<void> }} [options]
 *   the connection verdict, the running ids, and the registry's archive behavior.
 * @returns the registered route plus the recorded archive calls and emits.
 */
function fakeHost(options = {}) {
  const { rejection, running = [], archive = async () => {} } = options
  const calls = []
  const emitted = []
  const routes = []
  const ctx = {
    webServer: {
      register(candidate) {
        routes.push(candidate)
        return () => {}
      },
    },
    get(name) {
      if (name === 'connection') return { requestRejection: () => rejection }
      if (name === 'agents') return { get: id => (running.includes(id) ? { status: 'running' } : undefined) }
      if (name === 'workspaceRegistry') {
        return {
          archiveSession: async (id) => {
            calls.push(['archive', id])
            await archive(id)
          },
        }
      }
      return undefined
    },
    emit(event, payload) { emitted.push([event, payload]) },
    logger: { info() {}, warn() {} },
    inject(_services, callback) { callback(ctx) },
    effect(body) { body() },
  }
  apply(ctx)
  // The host half registers a route table (delete, delete-turn, edit-assistant,
  // records, move); this suite exercises the session-delete contract.
  const route = routes.find(candidate => candidate.path === DELETE_ROUTE)
  assert.ok(route !== undefined, 'apply must register the delete route')
  assert.equal(route.kind, 'exact')
  return { route, routes, calls, emitted }
}

/** POST one session id to a route and read its JSON answer. */
async function post(route, sessionId) {
  const { res, done } = fakeResponse()
  route.handler(fakeRequest({ body: JSON.stringify({ sessionId }) }), res)
  await done
  return { status: res.statusCode, body: res.text === '' ? undefined : JSON.parse(res.text) }
}

test('the delete route purges the session, archives it first, and broadcasts the removal', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const { route, calls, emitted } = fakeHost()

  const answer = await post(route, TARGET)
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body, { ok: true, removedDirs: 2, removedFiles: 2 })
  assert.deepEqual(calls, [['archive', TARGET]])
  assert.deepEqual(emitted, [['api-session/removed', TARGET]])

  assert.equal(await exists(join(sessionRoot(home), '--proj-a--', encodeSegment(TARGET))), false)
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json`)), false)
  // Still narrow: the sibling session and shared data survive the route too.
  assert.equal(await exists(join(projcacheDir(home), `${SIBLING}.json`)), true)
  assert.equal(await exists(join(home, 'attachments', `${TARGET}-blob.bin`)), true)
})

test('the delete route refuses a running session with 409 before archiving or deleting', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const { route, calls, emitted } = fakeHost({ running: [TARGET] })

  const answer = await post(route, TARGET)
  assert.equal(answer.status, 409)
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.error, 'session_running')
  assert.deepEqual(calls, [])
  assert.deepEqual(emitted, [])
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json`)), true)
})

test('the delete route refuses a session the registry reports as active', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const error = Object.assign(new Error('active'), { name: 'WorkspaceActiveSessionError' })
  const { route, emitted } = fakeHost({ archive: async () => { throw error } })

  const answer = await post(route, TARGET)
  assert.equal(answer.status, 409)
  assert.equal(answer.body.error, 'session_running')
  assert.deepEqual(emitted, [])
  assert.equal(await exists(join(sessionRoot(home), '--proj-a--', encodeSegment(TARGET))), true)
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json`)), true)
})

test('the delete route still purges a session the registry no longer knows', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const error = Object.assign(new Error('unknown'), { name: 'WorkspaceUnknownSessionError' })
  const { route, emitted } = fakeHost({ archive: async () => { throw error } })

  const answer = await post(route, TARGET)
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body, { ok: true, removedDirs: 2, removedFiles: 2 })
  assert.deepEqual(emitted, [['api-session/removed', TARGET]])
})

test('the delete route succeeds and removes the row when nothing existed at all', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const { route, emitted } = fakeHost()

  const answer = await post(route, 'session-00000000-0000-0000-0000-000000000000')
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body, { ok: true, removedDirs: 0, removedFiles: 0 })
  assert.deepEqual(emitted, [['api-session/removed', 'session-00000000-0000-0000-0000-000000000000']])
})

test('the delete route still removes the row when the purge itself fails', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const calls = []
  const emitted = []
  const ctx = {
    get(name) {
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'agents') return { get: () => undefined }
      if (name === 'workspaceRegistry') {
        return { archiveSession: async (id) => { calls.push(['archive', id]) } }
      }
      return undefined
    },
    emit(event, payload) { emitted.push([event, payload]) },
    logger: { info() {}, warn() {} },
  }
  // The seam: a purge that throws (a busy file) must not cancel the removal.
  const handler = createDeleteHandler({ purge: async () => { throw new Error('busy') } })

  const { res, done } = fakeResponse()
  await handler(ctx, fakeRequest({ body: JSON.stringify({ sessionId: TARGET }) }), res)
  await done
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.text), { ok: true, removedDirs: 0, removedFiles: 0, warning: 'purge_failed' })
  assert.deepEqual(calls, [['archive', TARGET]])
  assert.deepEqual(emitted, [['api-session/removed', TARGET]])
  // The purge failure leaves the real files untouched; a repeat delete purges.
  assert.equal(await exists(join(sessionRoot(home), '--proj-a--', encodeSegment(TARGET))), true)
})

test('the delete route keeps working when strict ctx.get reports every service absent', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const routes = []
  const emitted = []
  const ctx = {
    // The current implementations, reachable by property access.
    connection: { requestRejection: () => undefined },
    workspaceRegistry: { archiveSession: async () => {} },
    // A hot-reloaded host: the captured context's strict lookup reports the
    // services as absent because their fiber is no longer ACTIVE (cordis
    // `reflect.ts` `get(name, strict = true)`). The route must still work.
    get() { return undefined },
    webServer: { register(candidate) { routes.push(candidate); return () => {} } },
    emit(event, payload) { emitted.push([event, payload]) },
    logger: { info() {}, warn() {} },
    inject(_services, callback) { callback(ctx) },
    effect(body) { body() },
  }
  apply(ctx)
  const route = routes.find(candidate => candidate.path === DELETE_ROUTE)
  assert.ok(route !== undefined, 'apply must register the delete route')

  const answer = await post(route, TARGET)
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body, { ok: true, removedDirs: 2, removedFiles: 2 })
  assert.deepEqual(emitted, [['api-session/removed', TARGET]])
})

test('the delete route rejects unsafe ids and untrusted callers without touching the disk', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const { route, calls } = fakeHost()

  for (const sessionId of ['', '../x', 'a/b', 'a\\b', 'a\u0000b', '..']) {
    const answer = await post(route, sessionId)
    assert.equal(answer.status, 400, `id ${JSON.stringify(sessionId)} must be rejected with 400`)
    assert.equal(answer.body.error, 'invalid_session_id')
  }
  assert.deepEqual(calls, [])
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json`)), true)

  // The connection service's fence answers for the destructive route too.
  const untrusted = fakeHost({ rejection: 403 })
  const refused = await post(untrusted.route, TARGET)
  assert.equal(refused.status, 403)
  assert.deepEqual(untrusted.calls, [])
  assert.equal(await exists(join(projcacheDir(home), `${TARGET}.json`)), true)
})

test('the delete route rejects a wrong method with 405', async (t) => {
  const home = await fakeHome(t)
  useHome(t, home)
  const { route } = fakeHost()
  const { res, done } = fakeResponse()
  route.handler(fakeRequest({ method: 'GET' }), res)
  await done
  assert.equal(res.statusCode, 405)
})
