// Tests for the move core (lib/move.js) and the host-module resolver (lib/hostdeps.js).
//
// The DSH calls are driven through a fake context that records every call, so the
// ORDER the module promises — create → attach → verify → archive → purge → emit —
// is asserted as a list, not inferred. Two facts about the original are checked
// against the real filesystem instead of a mock: the purge (`lib/purge.js`) really
// removes `<DSH_HOME>/sessions/<project>/<id>/`, so a temp DSH home proves both
// that the copy step leaves the original alone and that the purge happens after
// the archive and before the `api-session/removed` relay.
//
// The host modules themselves are injected (`deps.hostModules`): real host loading
// is deliberately NOT exercised here (it needs a DSH installation on the machine),
// which is why the loader block below only tests the `exports`-map resolver
// against temp fake packages. Real loading was verified separately by hand.
//
// Run with: node --test
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { resolveEntryUrl, splitSpecifier } from '../lib/hostdeps.js'
import {
  HOST_MODULES_REQUIRED,
  MOVE_ERROR_CODES,
  MoveError,
  dshHomeOf,
  discardSessionCopy,
  latestCompletedPrefixBoundary,
  moveSession,
  normaliseForCompare,
  samePath,
} from '../lib/move.js'
import { defaultDshHome, encodeSegment, sessionRoot } from '../lib/purge.js'

/** A UUID-shaped source id, all safe characters (the normal case). */
const SOURCE_ID = 'session-11111111-2222-3333-4444-555555555555'

/**
 * A balanced completed-turn log written the way DSH writes one: the last
 * `turn/end` is at seq 5 and one standalone `session/title` follows it, so the
 * latest-completed-prefix boundary is 6, the inherited count is 7, and a fork
 * seed is 8 events (prefix + the `session/end-seed` marker).
 */
function sourceEvents() {
  const at = (type, seq, data = {}, extra = {}) => ({ type, seq, time: 1_000 + seq, data, ...extra })
  const turn = 1
  return [
    at('turn/start', 0, { turn }),
    at('user/message', 1, {
      message: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
      turn,
    }, { surfaceOp: 'append' }),
    at('step/start', 2, { turn, step: 1 }),
    at('assistant/message', 3, {
      message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      turn,
      step: 1,
    }),
    at('step/end', 4, { turn, step: 1 }),
    at('turn/end', 5, { turn, reason: { kind: 'completed' } }),
    at('session/title', 6, { title: 'a title' }),
  ]
}

/** Temp directory that is removed when the test ends. */
async function makeTemp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-move-test-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/** Create a directory (and its parents) inside a temp root. */
async function makeDir(root, name) {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  return dir
}

/**
 * Fake host modules: the four entry points lib/move.js takes from the host, with
 * the same runtime behaviour (`brandString` is identity, `SessionLogOffset`
 * validates its number, `buildForkSeed` appends the inherited marker).
 */
function fakeHostModules(calls) {
  return {
    brandString(value) {
      calls.push('brandString')
      return value
    },
    SessionLogOffset(value) {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`bad offset: ${String(value)}`)
      calls.push('SessionLogOffset')
      return value
    },
    buildForkSeed(events, boundary) {
      calls.push(`buildForkSeed:${boundary}`)
      const seed = events.slice(0, boundary + 1)
      seed.push({ type: 'session/end-seed', seq: boundary + 1, time: events[boundary].time, data: { inherited: true } })
      return seed
    },
    installModelSelection(agentCtx) {
      calls.push(`installModelSelection:${agentCtx?.id ?? 'ctx'}`)
      return () => {}
    },
  }
}

/**
 * One fake host world: a temp DSH home holding the source session's log
 * directory, a source workspace directory, a target workspace directory, and a
 * context that records every call.
 * @param {import('node:test').TestContext} t - the running test.
 * @param {object} [options] - knobs for the refusal paths.
 * @returns {Promise<object>} the world the assertions read.
 */
async function makeWorld(t, options = {}) {
  const root = await makeTemp(t)
  const home = await makeDir(root, 'dsh-home')
  const source = await makeDir(root, 'source-project')
  const target = await makeDir(root, 'target-project')

  // The original session's on-disk footprint, in the JSONL backend's layout.
  const originalDir = join(sessionRoot(home), 'project-key', encodeSegment(SOURCE_ID))
  await mkdir(originalDir, { recursive: true })
  await writeFile(join(originalDir, 'session.jsonl'), '{}\n', 'utf8')

  const calls = []
  const world = {
    root,
    home,
    source,
    target,
    originalDir,
    calls,
    created: [],
    createdSessionId: undefined,
    disposedChildren: 0,
    existsAtArchive: undefined,
    existsAtEmit: undefined,
    observationReleased: false,
    host: fakeHostModules(calls),
  }

  const events = options.events ?? sourceEvents()
  const fakeAgentCtx = { id: 'agent-ctx' }

  const ctx = {
    get(name) {
      if (name === 'agents') return agents
      if (name === 'sessions') return sessions
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'agentPresets') return options.noPresets === true ? undefined : presets
      if (name === 'agentDefaultModel') return defaultModel
      if (name === 'workspaceRegistry') return options.noRegistry === true ? undefined : registry
      return undefined
    },
    emit(event, sessionId) {
      calls.push(`emit:${event}:${sessionId}`)
      world.existsAtEmit = existsSync(originalDir)
    },
  }

  const defaultModel = {
    currentSelection() {
      return { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' }
    },
  }

  const presets = {
    async resolve(presetId) {
      calls.push(`presets.resolve:${presetId ?? 'default'}`)
      return { id: 'coder' }
    },
    async mount(agentCtx, resolvedId) {
      calls.push(`presets.mount:${resolvedId}`)
      assert.equal(agentCtx, fakeAgentCtx)
    },
  }

  const agents = {
    get(sessionId) {
      if (options.running === true && sessionId === SOURCE_ID) return { status: 'running' }
      return undefined
    },
    async create(createOptions) {
      calls.push('create')
      world.created.push(createOptions)
      world.createdSessionId = createOptions.sessionId
      if (options.createThrows === true) throw new Error('factory exploded')
      await createOptions.setup(fakeAgentCtx)
      return {
        async dispose() {
          calls.push('dispose-child')
          world.disposedChildren += 1
        },
      }
    },
  }

  const sessions = {
    get(sessionId) {
      calls.push(`sessions.get:${sessionId}`)
      if (sessionId !== world.createdSessionId) return undefined
      const seeded = world.created[0]?.seed?.length ?? 0
      return {
        // `seq` is the log length (`dsh-session` `Session.seq`).
        seq: options.sessionSeq ?? seeded,
        header: { id: sessionId, cwd: options.headerCwd ?? world.created[0]?.meta?.cwd },
      }
    },
    async flush() {
      calls.push('sessions.flush')
    },
  }

  const sessionQuery = {
    async observeSession(sessionId) {
      calls.push(`observe:${sessionId}`)
      assert.equal(sessionId, SOURCE_ID)
      if (options.observeThrows === true) throw new Error('SESSION_QUERY_SESSION_NOT_FOUND')
      return {
        // `sameAsTarget` spells the source directory as the target plus a
        // trailing separator: only a real realpath comparison sees one directory.
        header: { id: SOURCE_ID, cwd: options.sameAsTarget === true ? `${target}${sep}` : (options.sourceCwd ?? source) },
        events,
        projections: { values: { agentPreset: 'coder' } },
        [Symbol.dispose]() {
          world.observationReleased = true
        },
      }
    },
  }

  const workspace = {
    id: 'ws-target',
    path: target,
    async attachSession(sessionId) {
      calls.push(`attach:${sessionId}`)
    },
  }

  const registry = {
    async resolveByPath(path) {
      calls.push(`resolveByPath:${path}`)
      if (options.noWorkspace === true) return undefined
      return workspace
    },
    async archiveSession(sessionId) {
      calls.push(`archive:${sessionId}`)
      world.existsAtArchive = existsSync(originalDir)
      if (options.archiveError !== undefined) throw options.archiveError
    },
  }

  world.ctx = ctx
  return world
}

/** Run one move against a world and return the rejection, asserting it is a MoveError. */
async function expectMoveError(world, code) {
  await assert.rejects(
    () => moveSession(world.ctx, { sessionId: SOURCE_ID, targetPath: world.target, dshHome: world.home }, { hostModules: world.host }),
    (error) => {
      assert.ok(error instanceof MoveError, `expected a MoveError, got ${String(error)}`)
      assert.equal(error.code, code, `expected code "${code}", got "${error.code}" (${error.message})`)
      return true
    },
  )
}

test('dshHomeOf survives a context that throws on unknown property reads', () => {
  // Cordis contexts throw 'cannot get property "dshHome" without inject' when a
  // property they do not inject is read; the environment default must answer.
  const throwingCtx = {
    get dshHome() { throw new Error('cannot get property "dshHome" without inject') },
  }
  assert.equal(dshHomeOf(throwingCtx), defaultDshHome())
  assert.equal(dshHomeOf(throwingCtx, { dshHome: 'H:/other-home' }), 'H:/other-home')
  assert.equal(dshHomeOf({ dshHome: 'H:/from-ctx' }), 'H:/from-ctx')
})

test('every documented MoveError code is accepted, and only those', () => {
  assert.deepEqual(
    [...MOVE_ERROR_CODES],
    ['invalid', 'running', 'source_not_found', 'target_not_found', 'same_workspace', 'create_failed', 'verify_failed'],
  )
  for (const code of MOVE_ERROR_CODES) {
    const error = new MoveError(code, 'message')
    assert.equal(error.name, 'MoveError')
    assert.equal(error.code, code)
    assert.ok(error instanceof Error)
  }
  assert.throws(() => new MoveError('made_up', 'message'), TypeError)
})

test('latestCompletedPrefixBoundary mirrors the shipped fork helper', () => {
  const events = sourceEvents()
  // The standalone session/title after the last turn/end is included.
  assert.equal(latestCompletedPrefixBoundary(events), 6)
  // No completed turn at all: no boundary.
  assert.equal(latestCompletedPrefixBoundary(events.filter(event => event.type !== 'turn/end')), undefined)
  assert.equal(latestCompletedPrefixBoundary([]), undefined)
  // A following appended user message belongs to the NEXT turn, so it is excluded.
  const withNextPrompt = [...events, { type: 'user/message', seq: 7, time: 1, data: {}, surfaceOp: 'append' }]
  assert.equal(latestCompletedPrefixBoundary(withNextPrompt), 6)
  // So does a following turn/start and an inbox splice.
  assert.equal(latestCompletedPrefixBoundary([...events, { type: 'turn/start', seq: 7, time: 1, data: {} }]), 6)
  assert.equal(latestCompletedPrefixBoundary([...events, { type: 'agent/inbox/spliced', seq: 7, time: 1, data: {} }]), 6)
})

test('path comparison follows the workspace canon', () => {
  assert.equal(samePath('C:\\Work\\Proj\\', 'c:/work/proj', 'win32'), true)
  assert.equal(samePath('C:\\Work\\Proj', 'C:\\Work\\Other', 'win32'), false)
  assert.equal(samePath('/home/me/proj/', '/home/me/proj', 'linux'), true)
  assert.equal(samePath('/home/me/Proj', '/home/me/proj', 'linux'), false)
  assert.equal(samePath('', '/x', 'linux'), false)
  assert.equal(normaliseForCompare('C:\\', 'win32'), 'c:')
})

test('happy path: create → attach → verify → archive → purge → emit', async (t) => {
  const world = await makeWorld(t)
  const result = await moveSession(
    world.ctx,
    { sessionId: SOURCE_ID, targetPath: world.target, dshHome: world.home },
    { hostModules: world.host },
  )

  const childId = result.newSessionId
  assert.deepEqual(Object.keys(result), ['newSessionId'])
  assert.match(childId, /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

  // The full call sequence, in order: the copy is created, attached, verified,
  // and only then is the original archived and relayed as removed.
  assert.deepEqual(world.calls, [
    `observe:${SOURCE_ID}`,
    'buildForkSeed:6',
    'SessionLogOffset',
    'presets.resolve:coder',
    'brandString',
    'create',
    'installModelSelection:agent-ctx',
    'presets.mount:coder',
    `resolveByPath:${world.target}`,
    `attach:${childId}`,
    `sessions.get:${childId}`,
    'sessions.flush',
    `archive:${SOURCE_ID}`,
    `emit:api-session/removed:${SOURCE_ID}`,
  ])

  // The create call copies the official fork: same id shape, seed, branding,
  // options — and the ONE intended difference, cwd = the target.
  const createOptions = world.created[0]
  assert.equal(world.created.length, 1)
  assert.equal(createOptions.sessionId, childId)
  assert.equal(createOptions.meta.cwd, world.target)
  assert.equal(createOptions.meta.isSeeded, true)
  assert.equal(createOptions.meta.agentPreset, 'coder')
  assert.equal(createOptions.inheritedEventCount, 7)
  assert.equal(createOptions.seed.length, 8)
  assert.equal(createOptions.seed.at(-1).type, 'session/end-seed')
  assert.equal(createOptions.seed.at(-1).data.inherited, true)
  assert.equal(createOptions.seed.at(-1).seq, 7)
  assert.equal(typeof createOptions.setup, 'function')
  // agentOptions are live getters over the default-model selection.
  assert.equal(createOptions.agentOptions.provider, 'deepseek')
  assert.equal(createOptions.agentOptions.model, 'deepseek-chat')
  assert.equal(createOptions.agentOptions.reasoningEffort, 'medium')

  // The original was intact when archived, and already purged when relayed.
  assert.equal(world.existsAtArchive, true)
  assert.equal(world.existsAtEmit, false)
  assert.equal(existsSync(world.originalDir), false, 'the purged session directory must be gone')
  // The observation lease was released.
  assert.equal(world.observationReleased, true)
  // Nothing was disposed: the copy is the result.
  assert.equal(world.disposedChildren, 0)
})

test('a running source is refused before anything is read or created', async (t) => {
  const world = await makeWorld(t, { running: true })
  await expectMoveError(world, 'running')
  assert.deepEqual(world.calls, [], 'no observation, no create, no archive')
  assert.equal(world.created.length, 0)
  assert.equal(existsSync(world.originalDir), true)
})

test('the same workspace is refused before anything is created', async (t) => {
  const world = await makeWorld(t, { sameAsTarget: true })
  await expectMoveError(world, 'same_workspace')
  assert.equal(world.calls.includes('create'), false)
  assert.equal(world.calls.some(call => call.startsWith('buildForkSeed')), false)
  assert.equal(world.created.length, 0)
  assert.equal(existsSync(world.originalDir), true)
})

test('an unknown target workspace disposes and purges the copy it created', async (t) => {
  const world = await makeWorld(t, { noWorkspace: true })
  await expectMoveError(world, 'target_not_found')

  assert.equal(world.created.length, 1, 'the flow creates the copy before resolving the target')
  assert.ok(world.calls.includes('create'))
  assert.ok(world.calls.includes('dispose-child'), 'the half-made copy must be disposed')
  assert.equal(world.disposedChildren, 1)
  assert.equal(world.calls.some(call => call.startsWith('attach:')), false)
  assert.equal(world.calls.some(call => call.startsWith('archive:')), false)
  assert.equal(world.calls.some(call => call.startsWith('emit:')), false)
  assert.equal(existsSync(world.originalDir), true, 'the original is untouched')
})

test('a missing workspace registry is refused before anything is created', async (t) => {
  const world = await makeWorld(t, { noRegistry: true })
  await expectMoveError(world, 'target_not_found')
  assert.equal(world.created.length, 0)
  assert.equal(existsSync(world.originalDir), true)
})

test('failed verification keeps the original and throws away the copy', async (t) => {
  // The copy reports fewer events than its inherited prefix.
  const world = await makeWorld(t, { sessionSeq: 2 })
  await expectMoveError(world, 'verify_failed')

  assert.ok(world.calls.includes('create'))
  assert.ok(world.calls.includes('dispose-child'))
  assert.equal(world.calls.some(call => call.startsWith('archive:')), false, 'no archive on a failed verify')
  assert.equal(world.calls.some(call => call.startsWith('emit:')), false, 'no relay on a failed verify')
  assert.equal(world.existsAtArchive, undefined)
  assert.equal(world.existsAtEmit, undefined)
  assert.equal(existsSync(world.originalDir), true, 'the original is untouched')
})

test('a copy recording another cwd fails verification', async (t) => {
  const world = await makeWorld(t, { headerCwd: join(tmpdir(), 'somewhere-else') })
  await expectMoveError(world, 'verify_failed')
  assert.equal(world.calls.some(call => call.startsWith('archive:')), false)
  assert.equal(existsSync(world.originalDir), true)
})

test('bad ids and relative targets are rejected as invalid', async (t) => {
  const world = await makeWorld(t)
  const attempt = (request) => moveSession(world.ctx, request, { hostModules: world.host })
  await assert.rejects(() => attempt({ sessionId: '', targetPath: world.target }), { name: 'MoveError', code: 'invalid' })
  await assert.rejects(() => attempt({ sessionId: 42, targetPath: world.target }), { name: 'MoveError', code: 'invalid' })
  await assert.rejects(
    () => attempt({ sessionId: 'a/../../b', targetPath: world.target }),
    { name: 'MoveError', code: 'invalid' },
  )
  await assert.rejects(
    () => attempt({ sessionId: SOURCE_ID, targetPath: 'relative/dir' }),
    { name: 'MoveError', code: 'invalid' },
  )
  await assert.rejects(() => attempt({ sessionId: SOURCE_ID }), { name: 'MoveError', code: 'invalid' })
  assert.deepEqual(world.calls, [], 'validation happens before any host call')
})

test('an unreadable source is source_not_found and creates nothing', async (t) => {
  const world = await makeWorld(t, { observeThrows: true })
  await expectMoveError(world, 'source_not_found')
  assert.equal(world.created.length, 0)
  assert.equal(world.calls.some(call => call === 'create'), false)
})

test('a throwing factory is create_failed', async (t) => {
  const world = await makeWorld(t, { createThrows: true })
  await expectMoveError(world, 'create_failed')
  assert.equal(world.calls.some(call => call.startsWith('archive:')), false)
  assert.equal(existsSync(world.originalDir), true)
})

test('a source without a completed turn cannot be copied', async (t) => {
  const world = await makeWorld(t, { events: [{ type: 'turn/start', seq: 0, time: 1, data: {} }] })
  await expectMoveError(world, 'create_failed')
  assert.equal(world.created.length, 0)
})

test('a source the registry no longer knows is still purged and relayed', async (t) => {
  const unknown = new Error('unknown session "x"')
  unknown.name = 'WorkspaceUnknownSessionError'
  const world = await makeWorld(t, { archiveError: unknown })
  const result = await moveSession(
    world.ctx,
    { sessionId: SOURCE_ID, targetPath: world.target, dshHome: world.home },
    { hostModules: world.host },
  )
  assert.match(result.newSessionId, /^session-/)
  assert.ok(world.calls.includes(`archive:${SOURCE_ID}`))
  assert.ok(world.calls.includes(`emit:api-session/removed:${SOURCE_ID}`))
  assert.equal(existsSync(world.originalDir), false)
})

test('an archive refusal for activity turns into a running refusal and drops the copy', async (t) => {
  const active = new Error('session "x" still has activity')
  active.name = 'WorkspaceActiveSessionError'
  const world = await makeWorld(t, { archiveError: active })
  await expectMoveError(world, 'running')
  assert.equal(world.calls.some(call => call.startsWith('emit:')), false)
  assert.equal(world.disposedChildren, 1, 'the copy is not left behind')
  assert.equal(existsSync(world.originalDir), true, 'the original is untouched')
})

test('discardSessionCopy disposes the handle and purges the copy footprint', async (t) => {
  const root = await makeTemp(t)
  const home = await makeDir(root, 'home')
  const childId = 'session-99999999-8888-7777-6666-555555555555'
  const childDir = join(sessionRoot(home), 'some-project', encodeSegment(childId))
  await mkdir(childDir, { recursive: true })
  await writeFile(join(childDir, 'session.jsonl'), '{}\n', 'utf8')

  const calls = []
  const result = await discardSessionCopy({ get: () => undefined }, {
    childId,
    dshHome: home,
    handle: { async dispose() { calls.push('dispose') } },
  })
  assert.deepEqual(calls, ['dispose'])
  assert.deepEqual(result.failures, [])
  assert.equal(existsSync(childDir), false, 'the copy log directory is purged')
})

// ---------------------------------------------------------------------------
// Host-module resolver. Only the `exports`-map logic is exercised, against temp
// fake packages: real host loading needs a DSH installation and was verified
// manually (`node -e` against the loader), never in this suite.
// ---------------------------------------------------------------------------

test('splitSpecifier separates the package from its subpath', () => {
  assert.deepEqual(splitSpecifier('@deepseek-ai/dsh-session/fork'), {
    packageName: '@deepseek-ai/dsh-session',
    subpath: './fork',
  })
  assert.deepEqual(splitSpecifier('@deepseek-ai/dsh-session'), {
    packageName: '@deepseek-ai/dsh-session',
    subpath: '.',
  })
  assert.deepEqual(splitSpecifier('zod/v4/core'), { packageName: 'zod', subpath: './v4/core' })
  assert.deepEqual(splitSpecifier('zod'), { packageName: 'zod', subpath: '.' })
  assert.throws(() => splitSpecifier(''), TypeError)
  assert.throws(() => splitSpecifier('@scope'), TypeError)
  assert.throws(() => splitSpecifier('pkg/'), TypeError)
})

test('resolveEntryUrl understands the exports-map variants DSH ships', async (t) => {
  const root = await makeTemp(t)
  /** Write one file, creating its parents. */
  const write = async (file, content = 'export const marker = true\n') => {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content, 'utf8')
  }
  const writePackage = async (dir, pkg, files) => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
    for (const file of files) await write(join(dir, file))
  }

  // A: a subpath map — the shape `@deepseek-ai/dsh-session` uses.
  const scoped = join(root, '@deepseek-ai', 'fake-scoped')
  await writePackage(scoped, {
    name: '@deepseek-ai/fake-scoped',
    type: 'module',
    exports: {
      '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
      './fork': { types: './lib/types/fork.d.ts', default: './lib/types/fork.js' },
      './src/*': './src/*',
      './package.json': './package.json',
    },
  }, ['lib/index.js', 'lib/types/fork.js', 'src/thing.js', 'src/thing.ts'])

  assert.equal(resolveEntryUrl(root, '@deepseek-ai/fake-scoped'), pathToFileURL(join(scoped, 'lib/index.js')).href)
  // The subpath form is the whole point: `exports['.']` can never find this one.
  assert.equal(
    resolveEntryUrl(root, '@deepseek-ai/fake-scoped/fork'),
    pathToFileURL(join(scoped, 'lib/types/fork.js')).href,
  )
  // `types` is never chosen (a declaration file is not importable).
  assert.doesNotMatch(resolveEntryUrl(root, '@deepseek-ai/fake-scoped/fork'), /\.d\.ts$/)
  // A `*` pattern key.
  assert.equal(
    resolveEntryUrl(root, '@deepseek-ai/fake-scoped/src/thing.js'),
    pathToFileURL(join(scoped, 'src/thing.js')).href,
  )
  // An unexported subpath does not resolve.
  assert.equal(resolveEntryUrl(root, '@deepseek-ai/fake-scoped/nope'), null)

  // B: `exports` as a bare string, which only serves the root entry.
  const stringExports = join(root, 'fake-string')
  await writePackage(stringExports, { name: 'fake-string', type: 'module', exports: './main.js' }, ['main.js'])
  assert.equal(resolveEntryUrl(root, 'fake-string'), pathToFileURL(join(stringExports, 'main.js')).href)
  assert.equal(resolveEntryUrl(root, 'fake-string/sub'), null)

  // C: a conditions object without leading dots (root entry only); `require`
  // must lose to `import`.
  const conditions = join(root, 'fake-conditions')
  await writePackage(conditions, {
    name: 'fake-conditions',
    exports: { require: './cjs.cjs', import: './esm.js' },
  }, ['esm.js', 'cjs.cjs'])
  assert.equal(resolveEntryUrl(root, 'fake-conditions'), pathToFileURL(join(conditions, 'esm.js')).href)
  assert.equal(resolveEntryUrl(root, 'fake-conditions/sub'), null)

  // D: legacy layout with `main` and no exports map.
  const legacy = join(root, 'fake-legacy')
  await writePackage(legacy, { name: 'fake-legacy', main: 'index.js' }, ['index.js'])
  assert.equal(resolveEntryUrl(root, 'fake-legacy'), pathToFileURL(join(legacy, 'index.js')).href)

  // E: a mapped target that does not exist on disk.
  const dangling = join(root, 'fake-dangling')
  await writePackage(dangling, {
    name: 'fake-dangling',
    exports: { '.': './lib/missing.js' },
  }, [])
  assert.equal(resolveEntryUrl(root, 'fake-dangling'), null)

  // F: no package.json at all, and a root that is not a directory.
  assert.equal(resolveEntryUrl(root, 'fake-absent'), null)
  assert.equal(resolveEntryUrl(join(root, 'no-such-root'), 'fake-legacy'), null)
  assert.equal(resolveEntryUrl(root, ''), null)
})

test('the required host module list names the four packages the copy needs', () => {
  assert.deepEqual([...HOST_MODULES_REQUIRED], [
    '@deepseek-ai/dsh-brand',
    '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-session/fork',
    '@deepseek-ai/dsh-agent',
  ])
})
