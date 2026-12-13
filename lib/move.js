// dsh-next-session-kit — move one session to another workspace (node half).
//
// DSH has no in-place move: a session's storage path
// (`sessions/<projectKey(cwd)>/…`, `dsh-session-persistence-jsonl`
// `src/format.ts`) and its workspace membership are both derived from the
// IMMUTABLE `cwd` in its header, so the header of a stored session can never be
// rewritten. A "move" is therefore a copy-then-delete:
//
//   observe the source → seed a child with the target cwd → attach it to the
//   target workspace → VERIFY the copy → archive + purge the original.
//
// The copy mirrors the shipped fork (`dsh-api-session-controller`
// `src/commands.ts` `fork`, lines 230-312) instruction for instruction, because
// that is the ONE code path the host itself trusts to create a session with an
// inherited prefix:
//
//   commands.ts:239  `await this.ctx.sessionQuery.observeSession(id)` (cold-capable)
//   commands.ts:254  `latestCompletedPrefixBoundary(source.events)` — this module
//                    keeps a verbatim copy of that helper (commands.ts:75-85)
//   commands.ts:255  boundary must be an existing contiguous seq
//   commands.ts:264  `buildForkSeed(source.events, boundary)` (`dsh-session/fork`)
//   commands.ts:275  `childId = brandString(`session-${randomUUID()}`)`
//   commands.ts:276  preset id from the observation's projection
//                    (`agent.ts:468-473` `presetForObservation`) + `agent.ts:261-274`
//                    `composeAgent` (resolve, then mount in `setup`)
//   commands.ts:282  `inheritedEventCount: SessionLogOffset(boundary + 1)`
//   commands.ts:283  `meta: { cwd, isSeeded: true, agentPreset }`
//   commands.ts:290  `agentOptions` with live getters over
//                    `ctx.agentDefaultModel.currentSelection()` (`agent.ts:453-461`)
//   commands.ts:302  `await workspace.attachSession(childId)`
//
// The ONE intended difference: `meta.cwd` is the target directory instead of the
// source's. Everything after `create` is the ordering `lib/index.js` already uses
// for `/delete` and cannot be rearranged: `workspaceRegistry.archiveSession`
// (`dsh-workspace` `src/index.ts:381-408`) takes the row out of the sidebar
// durably, `purgeSession` removes the files, and `api-session/removed` drops the
// row immediately — and all of it happens only AFTER the copy is verified, so a
// failed move never destroys the original.
//
// Failure vocabulary: everything up to and including verification throws
// {@link MoveError} with one of {@link MOVE_ERROR_CODES}. A failure inside the
// final archive/purge step is an I/O failure on the ORIGINAL, not one of those
// preconditions: the underlying error is rethrown with `phase` attached (the
// copy is discarded again where that is still possible), and when only the purge
// failed the verified copy is kept and `newSessionId` names it. That is how a
// caller tells "nothing happened" apart from "the copy exists and the original
// may be half removed".
import { randomUUID } from 'node:crypto'
import { realpath as realpathImpl } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { loadHostModules } from './hostdeps.js'
import { assertSessionId, defaultDshHome, purgeSession } from './purge.js'

/** Every `MoveError.code` this module throws. */
export const MOVE_ERROR_CODES = Object.freeze([
  'invalid',
  'running',
  'source_not_found',
  'target_not_found',
  'same_workspace',
  'create_failed',
  'verify_failed',
])

/** The host packages one copy needs, by the specifiers the host itself imports. */
export const HOST_MODULES_REQUIRED = Object.freeze([
  '@deepseek-ai/dsh-brand', // brandString
  '@deepseek-ai/dsh-session', // SessionLogOffset
  '@deepseek-ai/dsh-session/fork', // buildForkSeed
  '@deepseek-ai/dsh-agent', // installModelSelection
])

/**
 * A "cannot move this session" rejection. `code` is the stable classifier the
 * browser half switches on; the message is for the user and for logs.
 */
export class MoveError extends Error {
  /**
   * @param {string} code - one of {@link MOVE_ERROR_CODES}.
   * @param {string} message - a human-readable reason, including the underlying cause.
   * @param {{ cause?: unknown, sessionId?: string, targetPath?: string }} [details]
   *   extra context worth keeping on the error object.
   */
  constructor(code, message, details = {}) {
    if (MOVE_ERROR_CODES.includes(code) === false) {
      // A typo here would silently invent a code the browser half never matches.
      throw new TypeError(`unknown MoveError code: ${String(code)}`)
    }
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    /** Stable name for callers that classify by `error.name`. */
    this.name = 'MoveError'
    /** Stable machine code (see {@link MOVE_ERROR_CODES}). */
    this.code = code
    if (details.sessionId !== undefined) this.sessionId = details.sessionId
    if (details.targetPath !== undefined) this.targetPath = details.targetPath
  }
}

/**
 * Resolve the latest completed-turn prefix from a Session event log.
 *
 * Verbatim copy of the shipped helper the official fork uses
 * (`dsh-api-session-controller` `src/commands.ts:75-85`), so an omitted boundary
 * here means exactly what it means there: the last `turn/end`, extended over the
 * standalone events that follow until the next turn, appended user message, or
 * inbox splice begins.
 * @param {readonly {type: string, seq: number, surfaceOp?: string}[]} events
 *   the source log, contiguous from seq 0.
 * @returns {number|undefined} the inclusive boundary seq, or undefined without a completed turn.
 */
export function latestCompletedPrefixBoundary(events) {
  if (!Array.isArray(events)) return undefined
  let lastTurnEnd
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type !== 'turn/end') continue
    lastTurnEnd = event
    break
  }
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

/**
 * Normalise one path for string comparison: one separator style, no trailing
 * separator, and — on Windows, where the filesystem is case-insensitive — case
 * folded. This is the fallback used when `realpath` cannot resolve a path.
 * @param {string} path - the path to normalise.
 * @param {NodeJS.Platform} [platform] - injected for deterministic tests.
 * @returns {string} the comparable spelling.
 */
export function normaliseForCompare(path, platform = process.platform) {
  let out = String(path)
  if (platform === 'win32') out = out.replaceAll('/', '\\')
  out = out.replace(/[\\/]+$/, '')
  if (out === '') return platform === 'win32' ? '\\' : '/'
  return platform === 'win32' ? out.toLowerCase() : out
}

/**
 * Compare two already-canonical paths.
 * @param {string} left - first path.
 * @param {string} right - second path.
 * @param {NodeJS.Platform} [platform] - injected for deterministic tests.
 * @returns {boolean} whether both spell the same location.
 */
export function samePath(left, right, platform = process.platform) {
  if (typeof left !== 'string' || left.length === 0) return false
  if (typeof right !== 'string' || right.length === 0) return false
  return normaliseForCompare(left, platform) === normaliseForCompare(right, platform)
}

/**
 * Whether two paths name the same directory, using the ONE uniqueness canon
 * `dsh-workspace` uses (`src/paths.ts` `realpathNormalize`): `fs.realpath`, which
 * resolves trailing slashes, `..` segments, and symlinks. A path that does not
 * exist cannot be canonicalised, so it falls back to `path.resolve` plus
 * {@link samePath} (case-insensitive on Windows).
 * @param {string} left - first path.
 * @param {string} right - second path.
 * @param {{ platform?: NodeJS.Platform, realpath?: (path: string) => Promise<string> }} [options]
 *   injected seams for tests.
 * @returns {Promise<boolean>} whether both paths name the same directory.
 */
export async function sameDirectory(left, right, options = {}) {
  if (typeof left !== 'string' || left.length === 0) return false
  if (typeof right !== 'string' || right.length === 0) return false
  const platform = options.platform ?? process.platform
  const realpath = options.realpath ?? realpathImpl
  const canonical = async (path) => {
    try {
      return await realpath(path)
    } catch {
      // Missing path (or no permission): compare the resolved spelling instead.
      return resolve(path)
    }
  }
  return samePath(await canonical(left), await canonical(right), platform)
}

/**
 * Validate the request before anything is read, created, or removed.
 * @param {{ sessionId?: unknown, targetPath?: unknown }} request - the caller's input.
 * @returns {{ sessionId: string, targetPath: string }} the narrowed values.
 * @throws {MoveError} `invalid` for an unusable id or a non-absolute target.
 */
export function validateMoveRequest(request) {
  const sessionId = request?.sessionId
  const targetPath = request?.targetPath
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new MoveError('invalid', 'sessionId must be a non-empty string')
  }
  try {
    // The same validation the purge applies, so an id can never widen the blast radius.
    assertSessionId(sessionId)
  } catch (error) {
    throw new MoveError('invalid', `sessionId is not usable: ${error.message}`, { sessionId, cause: error })
  }
  if (typeof targetPath !== 'string' || targetPath.length === 0) {
    throw new MoveError('invalid', 'targetPath must be a non-empty string', { sessionId })
  }
  if (!isAbsolute(targetPath)) {
    throw new MoveError('invalid', `targetPath must be absolute, got "${targetPath}"`, { sessionId, targetPath })
  }
  return { sessionId, targetPath }
}

/**
 * Read one Host service the way the host itself reads it: through `ctx.get`, with
 * a plain property read as the fallback a test double can provide.
 * @param {any} ctx - host context.
 * @param {string} name - service name (`agents`, `sessions`, `sessionQuery`, …).
 * @returns {any} the service, or undefined.
 */
export function serviceOf(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  const viaGet = typeof ctx.get === 'function' ? ctx.get(name) : undefined
  if (viaGet !== undefined) return viaGet
  return ctx[name]
}

/**
 * Whether an agent for this session is currently running. A running session is
 * refused before anything is read or created: purging the log of a session an
 * agent is appending to would corrupt it.
 * @param {any} ctx - host context.
 * @param {string} sessionId - the candidate.
 * @returns {boolean} whether it is running.
 */
export function isSessionRunning(ctx, sessionId) {
  const agents = serviceOf(ctx, 'agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  return agent?.status === 'running'
}

/**
 * The number of events in a live Session. `Session.seq` is documented as "the
 * next event's sequence number — always the log length"
 * (`dsh-session` `src/index.ts:790-793`); the alternatives cover a double/other
 * build and a test double.
 * @param {any} session - a Session (or a look-alike).
 * @returns {number|undefined} the log length, when it can be read.
 */
export function sessionLogLength(session) {
  if (session === undefined || session === null) return undefined
  if (typeof session.seq === 'number') return session.seq
  if (typeof session.log?.length === 'number') return session.log.length
  if (typeof session.eventCount === 'number') return session.eventCount
  return undefined
}

/**
 * Classify a `workspaceRegistry.archiveSession` rejection, the way `lib/index.js`
 * already does for `/delete`: the registry refuses a session that still has
 * activity (`WorkspaceActiveSessionError`) and one it cannot see
 * (`WorkspaceUnknownSessionError`).
 * @param {unknown} error - the rejection.
 * @returns {'active'|'unknown'|'other'} the classification.
 */
export function classifyArchiveError(error) {
  const name = typeof error?.name === 'string' && error.name.length > 0
    ? error.name
    : (error?.constructor?.name ?? '')
  const message = typeof error?.message === 'string' ? error.message : ''
  if (name.includes('ActiveSession') || /active/i.test(message)) return 'active'
  if (name.includes('UnknownSession') || /unknown/i.test(message)) return 'unknown'
  return 'other'
}

/**
 * The DSH home whose `sessions/` and `storages/` trees the purge addresses.
 * @param {any} ctx - host context (may carry a resolved `dshHome`).
 * @param {{ dshHome?: string }} [request] - an explicit override.
 * @returns {string} the absolute home.
 */
export function dshHomeOf(ctx, request = {}) {
  // A Cordis context THROWS when a property it does not inject is read
  // ('cannot get property "dshHome" without inject'), so the lookup is
  // guarded: the environment default answers instead of the route failing.
  let fromCtx
  try {
    fromCtx = ctx?.dshHome
  } catch {
    fromCtx = undefined
  }
  const explicit = request?.dshHome ?? fromCtx
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  return defaultDshHome()
}

/**
 * The `agentOptions` the official fork passes: three live getters, so a Session
 * that records no selection follows later default-model changes
 * (`dsh-api-session-controller` `src/agent.ts:453-461`).
 * @param {any} ctx - host context carrying `agentDefaultModel`.
 * @returns {{ get provider(): string, get model(): string, get reasoningEffort(): any }} the options.
 * @throws {MoveError} `create_failed` when the default-model service is absent.
 */
export function defaultAgentOptions(ctx) {
  const defaults = serviceOf(ctx, 'agentDefaultModel')
  if (defaults === undefined || typeof defaults.currentSelection !== 'function') {
    throw new MoveError(
      'create_failed',
      'the agentDefaultModel service is unavailable, so the copy cannot inherit a model route',
    )
  }
  return {
    get provider() { return defaults.currentSelection().provider },
    get model() { return defaults.currentSelection().model },
    get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
  }
}

/**
 * Release one SessionObservation lease (it is `Disposable`; see
 * `dsh-session-query` `src/observation.ts`). Best effort: a lease release must
 * never turn a successful move into a failure.
 * @param {any} observation - the lease to release.
 * @returns {void}
 */
function releaseObservation(observation) {
  if (observation === undefined || observation === null) return
  try {
    const dispose = observation[Symbol.dispose] ?? observation.dispose
    if (typeof dispose === 'function') dispose.call(observation)
  } catch {
    // The lease is unused after this point either way.
  }
}

/**
 * Load the four host packages a copy needs, naming every module that is missing.
 * Loaded by file URL (`lib/hostdeps.js`) because a bare `import` of these peers
 * fails on a desktop profile; there is no bare import at this module's top level.
 * @param {string[]} [names] - specifiers to load.
 * @returns {Promise<Record<string, any>>} the needed entry points, keyed by purpose.
 * @throws {MoveError} `create_failed`, naming the missing module.
 */
export async function loadHostModulesForMove(names = HOST_MODULES_REQUIRED) {
  const loaded = await loadHostModules(names)
  const notes = loaded.notes ?? []
  const missing = names.filter((name) => loaded[name] === null || loaded[name] === undefined)
  if (missing.length > 0) {
    throw new MoveError(
      'create_failed',
      `host module(s) unavailable: ${missing.join(', ')} — ${notes.join(' | ')}`,
    )
  }
  const brandString = loaded['@deepseek-ai/dsh-brand']?.brandString
  const SessionLogOffset = loaded['@deepseek-ai/dsh-session']?.SessionLogOffset
  const buildForkSeed = loaded['@deepseek-ai/dsh-session/fork']?.buildForkSeed
  const installModelSelection = loaded['@deepseek-ai/dsh-agent']?.installModelSelection
  const absent = [
    ['@deepseek-ai/dsh-brand#brandString', brandString],
    ['@deepseek-ai/dsh-session#SessionLogOffset', SessionLogOffset],
    ['@deepseek-ai/dsh-session/fork#buildForkSeed', buildForkSeed],
    ['@deepseek-ai/dsh-agent#installModelSelection', installModelSelection],
  ].filter(([, value]) => typeof value !== 'function')
  if (absent.length > 0) {
    throw new MoveError(
      'create_failed',
      `host module export(s) unavailable: ${absent.map(([name]) => name).join(', ')} — ${notes.join(' | ')}`,
    )
  }
  return {
    brandString,
    SessionLogOffset,
    buildForkSeed,
    installModelSelection,
    notes,
  }
}

/**
 * Verify the copy BEFORE anything is destroyed. Three independent facts are
 * required: the child is in the store, it holds at least the inherited prefix
 * (exactly the seed length, or more when `setup` appended its own events such as
 * `model/selection` and `agent-preset/selected`), and its header cwd is the
 * target directory. A live store is flushed first when it exposes `flush`
 * (`dsh-session` `src/index.ts:1422`), so the check reads durable state.
 * @param {any} ctx - host context.
 * @param {{ childId: string, targetPath: string, seedLength: number, inheritedEventCount: number,
 *   sameDirectory?: (left: string, right: string) => Promise<boolean> }} request - what to check.
 * @returns {Promise<{ ok: boolean, via?: string, count?: number, reason?: string }>} the verdict.
 */
export async function verifySessionCopy(ctx, request) {
  const { childId, targetPath, seedLength, inheritedEventCount } = request
  const compare = request.sameDirectory ?? sameDirectory
  const sessions = serviceOf(ctx, 'sessions')
  const session = typeof sessions?.get === 'function' ? sessions.get(childId) : undefined
  if (session === undefined || session === null) {
    // Some deployments do not expose the live store on this context; the query
    // service can still prove the copy exists, cold-capable.
    const query = serviceOf(ctx, 'sessionQuery')
    if (typeof query?.observeSession !== 'function') {
      return { ok: false, reason: `the copy "${childId}" is not in the session store` }
    }
    let observation
    try {
      observation = await query.observeSession(childId)
      const count = observation?.events?.length
      if (typeof count !== 'number') {
        return { ok: false, reason: `the copy "${childId}" reports no event count` }
      }
      if (count < inheritedEventCount) {
        return {
          ok: false,
          reason: `the copy "${childId}" holds ${count} event(s), below its inherited prefix of ${inheritedEventCount}`,
        }
      }
      return { ok: true, via: 'session-query', count }
    } catch (error) {
      return { ok: false, reason: `the copy "${childId}" cannot be observed: ${String(error?.message ?? error)}` }
    } finally {
      releaseObservation(observation)
    }
  }
  if (typeof sessions.flush === 'function') {
    try {
      await sessions.flush(session)
    } catch (error) {
      return { ok: false, reason: `the copy "${childId}" failed its durability flush: ${String(error?.message ?? error)}` }
    }
  }
  const count = sessionLogLength(session)
  if (typeof count !== 'number') {
    return { ok: false, reason: `the copy "${childId}" reports no log length` }
  }
  if (count !== seedLength && count < inheritedEventCount) {
    return {
      ok: false,
      reason: `the copy "${childId}" holds ${count} event(s); the seed held ${seedLength} (inherited prefix ${inheritedEventCount})`,
    }
  }
  const headerCwd = session.header?.cwd
  if (typeof headerCwd === 'string' && !(await compare(headerCwd, targetPath))) {
    return { ok: false, reason: `the copy "${childId}" records cwd "${headerCwd}", not "${targetPath}"` }
  }
  return { ok: true, via: 'session-store', count }
}

/**
 * Tear a half-made copy down: dispose the Agent handle (stops the loop and
 * unregisters it — `dsh-agent` `AgentHandle.dispose`), then purge the copy's own
 * files. Best effort by contract: cleanup must never mask the failure that
 * caused it, and the child is always an id this call created.
 * @param {any} ctx - host context.
 * @param {{ childId: string, handle?: any, dshHome: string }} request - what to discard.
 * @returns {Promise<{ failures: unknown[] }>} cleanup failures, for logging only.
 */
export async function discardSessionCopy(ctx, request) {
  const { childId, handle, dshHome } = request
  const failures = []
  try {
    if (handle !== undefined && handle !== null && typeof handle.dispose === 'function') {
      await handle.dispose()
    } else {
      const agents = serviceOf(ctx, 'agents')
      const agent = typeof agents?.get === 'function' ? agents.get(childId) : undefined
      if (typeof agent?.dispose === 'function') await agent.dispose()
    }
  } catch (error) {
    failures.push(error)
  }
  try {
    await purgeSession({ dshHome, sessionId: childId })
  } catch (error) {
    failures.push(error)
  }
  return { failures }
}

/**
 * Move one session to another workspace by creating a copy there, verifying it,
 * and only then purging the original.
 * @param {any} ctx - host context: `sessionQuery`, `agents`, `sessions`,
 *   `agentPresets`, `agentDefaultModel`, `workspaceRegistry` (all read through
 *   `ctx.get`, so a test double only needs `get`).
 * @param {{ sessionId: string, targetPath: string, dshHome?: string }} request
 *   the session to move and the absolute directory of the target workspace.
 * @param {{ hostModules?: Record<string, any> }} [deps] - a pre-loaded host module
 *   set (tests use it to stay off the real host tree); omitted in production.
 * @returns {Promise<{ newSessionId: string }>} the id of the copy in the target.
 * @throws {MoveError} for every precondition failure, before anything is destroyed.
 */
export async function moveSession(ctx, request, deps = {}) {
  const { sessionId, targetPath } = validateMoveRequest(request)
  const details = { sessionId, targetPath }

  // 2. A running session is refused before it is even read.
  if (isSessionRunning(ctx, sessionId)) {
    throw new MoveError('running', '该会话正在运行，请先停止后再移动。', details)
  }

  // 3. Read the source the way the official fork does: one cold-capable
  //    observation lease carrying the header, events, and projections.
  const query = serviceOf(ctx, 'sessionQuery')
  if (query === undefined || typeof query.observeSession !== 'function') {
    throw new MoveError('source_not_found', 'the sessionQuery service is unavailable, so the source cannot be read', details)
  }
  let observation
  try {
    observation = await query.observeSession(sessionId)
  } catch (error) {
    throw new MoveError('source_not_found', `session "${sessionId}" not found: ${String(error?.message ?? error)}`, {
      ...details,
      cause: error,
    })
  }

  try {
    // 4. Same-workspace refusal, before anything is created. Both spellings go
    //    through the workspace canon (`dsh-workspace` `src/paths.ts`).
    const sourceCwd = observation?.header?.cwd
    if (typeof sourceCwd === 'string' && await sameDirectory(sourceCwd, targetPath)) {
      throw new MoveError('same_workspace', `session "${sessionId}" already lives in "${targetPath}"`, details)
    }

    // The copy is only useful if some workspace will take it. Checked before the
    // create so a missing registry cannot leave a straggler behind.
    const registry = serviceOf(ctx, 'workspaceRegistry')
    if (registry === undefined || typeof registry.resolveByPath !== 'function') {
      throw new MoveError('target_not_found', 'the workspaceRegistry service is unavailable, so no target workspace can be resolved', details)
    }

    // 3b. Boundary and seed, exactly as the fork builds them (commands.ts:254-264).
    const events = Array.isArray(observation?.events) ? observation.events : []
    const boundary = latestCompletedPrefixBoundary(events)
    if (boundary === undefined || events[boundary]?.seq !== boundary) {
      throw new MoveError('create_failed', `session "${sessionId}" has no completed turn to copy`, details)
    }

    const host = deps.hostModules ?? await loadHostModulesForMove()
    const seed = host.buildForkSeed(events, boundary)
    if (!Array.isArray(seed) || seed.length <= boundary) {
      throw new MoveError('create_failed', `buildForkSeed returned no usable seed for session "${sessionId}"`, details)
    }
    // commands.ts:282 — the inherited prefix is the boundary plus its marker.
    const inheritedEventCount = host.SessionLogOffset(boundary + 1)

    // commands.ts:276 / agent.ts:261-274 — resolve the preset id from the
    // observation's projection, then mount it during setup.
    const presets = serviceOf(ctx, 'agentPresets')
    const presetId = observation?.projections?.values?.agentPreset ?? undefined
    let resolvedId
    if (presets !== undefined && typeof presets.resolve === 'function') {
      try {
        resolvedId = (await presets.resolve(presetId)).id
      } catch (error) {
        throw new MoveError('create_failed', `cannot resolve the agent preset for session "${sessionId}": ${String(error?.message ?? error)}`, {
          ...details,
          cause: error,
        })
      }
    }

    // commands.ts:275 — the same id shape the official fork mints.
    const childId = host.brandString(`session-${randomUUID()}`)
    const agentOptions = defaultAgentOptions(ctx)
    const setup = async (agentCtx) => {
      host.installModelSelection(agentCtx)
      if (presets !== undefined && typeof presets.mount === 'function') await presets.mount(agentCtx, resolvedId)
    }

    let handle
    try {
      const agents = serviceOf(ctx, 'agents')
      if (agents === undefined || typeof agents.create !== 'function') {
        throw new TypeError('the agents service is unavailable')
      }
      handle = await agents.create({
        sessionId: childId,
        seed,
        inheritedEventCount,
        meta: { cwd: targetPath, isSeeded: true, agentPreset: resolvedId },
        agentOptions,
        setup,
      })
    } catch (error) {
      throw new MoveError('create_failed', `failed to create the copy of session "${sessionId}": ${String(error?.message ?? error)}`, {
        ...details,
        cause: error,
      })
    }

    const dshHome = dshHomeOf(ctx, request)
    let discarded = false
    const discard = async () => {
      if (discarded) return
      discarded = true
      await discardSessionCopy(ctx, { childId, handle, dshHome })
    }

    // 5. Attach the copy to the target workspace (commands.ts:300-310).
    let workspace
    try {
      workspace = await registry.resolveByPath(targetPath)
    } catch (error) {
      await discard()
      throw new MoveError('target_not_found', `no workspace owns "${targetPath}": ${String(error?.message ?? error)}`, {
        ...details,
        cause: error,
      })
    }
    if (workspace === undefined || workspace === null || typeof workspace.attachSession !== 'function') {
      await discard()
      throw new MoveError('target_not_found', `no workspace owns "${targetPath}", so there is nowhere to attach the copy`, details)
    }
    try {
      await workspace.attachSession(childId)
    } catch (error) {
      await discard()
      throw new MoveError('target_not_found', `the copy of "${sessionId}" could not attach to the workspace at "${targetPath}": ${String(error?.message ?? error)}`, {
        ...details,
        cause: error,
      })
    }

    // 6. Verify the copy. The original is still untouched here.
    const verdict = await verifySessionCopy(ctx, {
      childId,
      targetPath,
      seedLength: seed.length,
      inheritedEventCount,
    })
    if (!verdict.ok) {
      await discard()
      throw new MoveError('verify_failed', verdict.reason ?? `the copy "${childId}" could not be verified`, details)
    }

    // 7. Only now destroy the original: archive, purge, relay. The order is the
    //    proven one from lib/index.js's /delete route.
    try {
      await registry.archiveSession(sessionId)
    } catch (error) {
      const kind = classifyArchiveError(error)
      if (kind === 'active') {
        // The source started running between the check and the archive: keep the
        // original and leave nothing behind.
        await discard()
        throw new MoveError('running', '该会话正在运行，请先停止后再移动。', { ...details, cause: error })
      }
      // 'unknown': the registry no longer knows the id, so the list already omits
      // it; the log on disk is what the purge addresses. Anything else means the
      // copy exists but the original could not be archived: the copy is discarded
      // again so no half-move survives, and the I/O failure is rethrown annotated.
      if (kind !== 'unknown') {
        await discard()
        throw withMovePhase(error, 'archive', details)
      }
    }
    try {
      await purgeSession({ dshHome, sessionId })
    } catch (error) {
      // The original may be half removed: keep the verified copy and say so.
      throw withMovePhase(error, 'purge', { ...details, newSessionId: childId })
    }
    if (typeof ctx.emit === 'function') ctx.emit('api-session/removed', sessionId)

    // 8.
    return { newSessionId: childId }
  } finally {
    releaseObservation(observation)
  }
}

/**
 * Attach the phase (and, when the copy survives, its identity) to a
 * post-verification I/O failure, so a caller can tell "nothing happened" apart
 * from "the copy exists".
 * @param {unknown} error - the underlying rejection, rethrown unchanged.
 * @param {'archive'|'purge'} phase - where the move stopped.
 * @param {{ sessionId: string, targetPath: string, newSessionId?: string }} context - identifiers.
 * @returns {any} the same error object, annotated.
 */
function withMovePhase(error, phase, context) {
  const target = error instanceof Error ? error : new Error(String(error))
  target.phase = phase
  target.sessionId = context.sessionId
  target.targetPath = context.targetPath
  if (context.newSessionId !== undefined) target.newSessionId = context.newSessionId
  return target
}
