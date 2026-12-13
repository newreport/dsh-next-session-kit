// dsh-next-session-kit — node half (host plugin).
//
// The host half owns five exact routes on DSH's shared `/api` channel; the
// browser half (lib/client.js) addresses them document-relatively as
// `api/dsh-next-session-kit/...`. One route table ({@link ROUTES}) declares
// them, and `connection.fetch.register` admits each request: DSH's connection
// carrier applies its Host/Origin fence and browser authentication, and only an
// owner peer reaches an exact route, so this package never hand-rolls a fence.
//
//   POST /api/dsh-next-session-kit/delete           { sessionId }
//     → 200 { ok, removedDirs, removedFiles } (+ warning when the purge failed)
//     → 400 / 409 / 500
//   POST /api/dsh-next-session-kit/delete-turn      { sessionId, turn }
//     → 200 { ok, turn, shadowedSeqs }
//     → 400 invalid_session_id | invalid_turn | bad_request
//     → 404 session_not_live
//     → 409 session_running
//     → 422 turn_not_found | already_deleted | unbalanced | system_head
//     → 500 host_dependency_unavailable | delete_turn_failed
//   POST /api/dsh-next-session-kit/edit-assistant   { sessionId, seq, text }
//     → 200 { ok, seq } / 400 / 404 session_not_live / 409 / 422
//       not_assistant_message / 500
//   GET  /api/dsh-next-session-kit/records?sessionId=…
//     → 200 { ok, edits, editHistory, deletedTurns } / 400 / 404 not_found
//   POST /api/dsh-next-session-kit/move             { sessionId, targetWorkspaceId }
//     → 200 { ok, newSessionId } / 400 / 409 session_running / 500 move_failed
//
// `/delete` is the shipped-delete recipe: archive first
// (`workspaceRegistry.archiveSession`), then relay `api-session/removed` so the
// row leaves the GUI, then remove the log directory and the projection-cache
// document. A purge that finds nothing or fails on a busy file still answers
// 200 — the row is already archived and removed, and a repeat delete purges
// whatever survived.
//
// `/delete-turn`, `/edit-assistant` and `/records` all APPEND to the live log
// through official seams and never rewrite it; the model-context effect comes
// from a surface `replace` and from a registered message projection. The three
// are implemented in `lib/turns.js` and `lib/assistant-edit.js`, which carry the
// contract comments; this module only wires them to HTTP and to the host
// services.
//
// Host packages are NOT imported at the top of this file: a profile plugin
// cannot resolve `@deepseek-ai/*` beside itself (`autoInstallPeers: false`), so
// `lib/hostdeps.js` loads the host's own tree by file URL. One subtlety is
// load-bearing here: `appendPluginRecord` ends in `session.#appendRecord(...)`,
// a PRIVATE method, so only the exact module instance that created the host's
// `Session` class can append for it — a second copy of `@deepseek-ai/dsh-session`
// throws "cannot read private member". {@link hostSessionApi} therefore accepts
// a loaded tree only when `session instanceof thatTree.Session`.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assistantEditProjection, editAssistantMessage, planAssistantEdit } from './assistant-edit.js'
import { assertSessionId, purgeSession } from './purge.js'
import {
  balancedAfter,
  balancedBefore,
  deleteTurn,
  planTurnDelete,
  readRecords,
} from './turns.js'
import { candidateRoots, loadHostModule, resolveEntryUrl } from './hostdeps.js'

/** Stable Cordis plugin name (also the package id the client half rides on). */
export const name = 'dsh-next-session-kit'

/** Services this host row needs before it activates. */
export const inject = ['connection']

/**
 * Every route lives on DSH's shared `/api` channel, registered through
 * `connection.fetch.register` exactly like the shipped session-log-export
 * plugin (`dsh-session-log-export` `src/routes.ts`: absolute `/api/...` for the
 * host, document-relative `api/...` for the browser).
 *
 * This is not a style choice. A route registered directly on `webServer` at a
 * top-level path (`/_dsh/...`) has to bring its own auth: our first version
 * did, with `connection.requestRejection`, and that fence was the single point
 * of failure — it answered 403 `connection_unavailable` whenever the captured
 * context could not see the service, and the browser could not reach the
 * handler at all in deployments whose document is served from a sub-path or a
 * desktop protocol handler. Routes on `/api` inherit the transport DSH's own
 * client already uses successfully everywhere: admission, cookie/native-token
 * authentication, and document-relative addressing.
 */

/** Permanently delete one archived session (and its local files). */
export const DELETE_ROUTE = '/api/dsh-next-session-kit/delete'

/** Remove one turn from a live session's model context. */
export const DELETE_TURN_ROUTE = '/api/dsh-next-session-kit/delete-turn'

/** Edit one assistant reply in the model context. */
export const EDIT_ASSISTANT_ROUTE = '/api/dsh-next-session-kit/edit-assistant'

/** Read this plugin's own bookkeeping records for one session. */
export const RECORDS_ROUTE = '/api/dsh-next-session-kit/records'

/** Copy one session into another workspace. */
export const MOVE_ROUTE = '/api/dsh-next-session-kit/move'

/** Request bodies are small: one id, or one id plus a bounded text. */
const MAX_BODY_BYTES = 64 * 1024

/** This deployment's DSH home: `DSH_HOME`, else `<homedir>/.dsh`. */
function dshHome() {
  const configured = process.env.DSH_HOME
  return configured !== undefined && configured !== '' ? configured : join(homedir(), '.dsh')
}

/** Read and parse one JSON request body. */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() === '' ? {} : JSON.parse(text)
}

/** Write one JSON response. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Classify an archive rejection: the registry refuses a session that still has
 * activity (`WorkspaceActiveSessionError`) and one it cannot see
 * (`WorkspaceUnknownSessionError`). Anything else stays an internal failure.
 * @param error - the rejection from `archiveSession`.
 * @returns 'active', 'unknown', or 'other'.
 */
function classifyArchiveError(error) {
  const name = typeof error?.name === 'string' && error.name.length > 0
    ? error.name
    : (error?.constructor?.name ?? '')
  const message = typeof error?.message === 'string' ? error.message : ''
  if (name.includes('ActiveSession') || /active/i.test(message)) return 'active'
  if (name.includes('UnknownSession') || /unknown/i.test(message)) return 'unknown'
  return 'other'
}

/** One error message safe to put in a response. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read one host service from a context, the way DSH's own route plugins do.
 *
 * `ctx.get(name)` is STRICT by default: cordis (`src/reflect.ts`) returns
 * nothing unless the providing fiber is currently ACTIVE. This host hot-reloads
 * changed profile modules on a timer, and after such a reload a context captured
 * at registration sees the service as absent — which is how every route here
 * started answering `403 connection_unavailable` although nothing was wrong
 * with the request. Property access walks the fiber chain and yields the
 * CURRENT implementation, which is what shipped plugins use
 * (`dsh-host-open-in-app`: `Reflect.get(ctx, 'connection')`;
 * `dsh-experimental-inspector`: `ctx.connection`).
 *
 * Order: property access (current implementation) → non-strict `get` (the last
 * implementation, still usable when its fiber is being swapped) → strict `get`.
 * Each step is guarded: property access throws when a context cannot see the
 * service at all.
 * @param ctx - host context.
 * @param name - service name.
 * @returns the service, or undefined when no step found one.
 */
function serviceOf(ctx, name) {
  try {
    const current = Reflect.get(ctx, name)
    if (current !== undefined && current !== null) return current
  } catch {
    // Not provisioned for this context: try the store lookups.
  }
  if (typeof ctx?.get === 'function') {
    try {
      const relaxed = ctx.get(name, false)
      if (relaxed !== undefined && relaxed !== null) return relaxed
    } catch {
      // Fall through to the strict lookup.
    }
    try {
      const strict = ctx.get(name)
      if (strict !== undefined && strict !== null) return strict
    } catch {
      // Absent.
    }
  }
  return undefined
}

/**
 * Parse a request body, answering 400 when it is not JSON.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 * @returns the parsed body, or undefined when a response was already sent.
 */
async function readPayload(req, res) {
  try {
    return await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'bad_request', message: messageOf(error) })
    return undefined
  }
}

/**
 * The live Session the request names, or undefined.
 * @param ctx - host context.
 * @param sessionId - the validated session id.
 * @returns the live session, or undefined when the id has no live instance.
 */
function liveSession(ctx, sessionId) {
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  return sessions.get(sessionId)
}

/**
 * Whether the agent owning one session is mid-turn. Composite operations of
 * this plugin refuse a running session for the same reason `/delete` does:
 * another writer is in the middle of the surface's expectations.
 * @param ctx - host context.
 * @param sessionId - session id to check.
 * @returns true when the agent reports `running`.
 */
function sessionRunning(ctx, sessionId) {
  const agents = serviceOf(ctx, 'agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  return agent?.status === 'running'
}

/**
 * Read and validate a `sessionId` request field, answering 400 on failure.
 * @param res - the HTTP response.
 * @param payload - the parsed body.
 * @returns the id, or undefined when a response was already sent.
 */
function requireSessionId(res, payload) {
  const sessionId = payload?.sessionId
  if (sessionId === undefined || sessionId === null || (typeof sessionId === 'string' && sessionId.length === 0)) {
    sendJson(res, 400, { ok: false, error: 'invalid_session_id', message: 'sessionId must be a non-empty string' })
    return undefined
  }
  // The same validation the filesystem core applies, answered as HTTP rather
  // than thrown: a hostile or malformed id never reaches a filesystem or a
  // 200000-event replay.
  try {
    assertSessionId(sessionId)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'invalid_session_id', message: messageOf(error) })
    return undefined
  }
  return sessionId
}

/**
 * One deletion request: archive the session, remove its own local files, and
 * relay the removal so the sidebar drops the row.
 * @param ctx - host context.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 */
/**
 * Build the delete route handler. `deps.purge` is the test seam: production
 * passes nothing and purges through the real filesystem core; a test can inject
 * a failing implementation to drive the purge-failure path.
 * @param deps - test dependencies.
 * @returns the handler `(ctx, req, res)`.
 */
export function createDeleteHandler(deps = {}) {
  const purge = deps.purge ?? purgeSession

  return async function handleDelete(ctx, req, res) {
  const payload = await readPayload(req, res)
  if (payload === undefined) return
  const sessionId = requireSessionId(res, payload)
  if (sessionId === undefined) return
  ctx.logger?.info?.(`dsh-next-session-kit: delete requested for ${sessionId}`)
  try {
    // Running turns are refused before anything is touched: deleting the log
    // of a session an agent is appending to would corrupt that session.
    if (sessionRunning(ctx, sessionId)) {
      sendJson(res, 409, { ok: false, error: 'session_running', message: '该会话正在运行，请先停止后再删除。' })
      return
    }
    // Archive first: it is the shipped, durable way to take the row out of the
    // sidebar, and the list is a persistence scan plus live in-memory sessions,
    // so removing the log alone would not make the row stay gone. An already
    // archived id resolves without writing, which keeps a repeat run idempotent.
    const registry = serviceOf(ctx, 'workspaceRegistry')
    if (registry === undefined) {
      sendJson(res, 500, { ok: false, error: 'registry_unavailable', message: 'workspace registry is unavailable' })
      return
    }
    try {
      await registry.archiveSession(sessionId)
    } catch (error) {
      const kind = classifyArchiveError(error)
      if (kind === 'active') {
        sendJson(res, 409, { ok: false, error: 'session_running', message: '该会话正在运行，请先停止后再删除。' })
        return
      }
      // 'unknown': the registry no longer knows the id, so the list already
      // omits it. The log may still be on disk, and that is what gets purged.
      if (kind !== 'unknown') throw error
    }
    // The row leaves the GUI through the shipped relay the session controller
    // already uses for disposed sessions. It is emitted once the delete has been
    // accepted — the session is archived — so a purge that finds nothing or
    // fails on a busy file still removes the row. Data that survives stays
    // archived, and a repeat delete purges it.
    let removedDirs = 0
    let removedFiles = 0
    let warning = null
    try {
      const result = await purge({ dshHome: dshHome(), sessionId })
      removedDirs = result.removedDirs
      removedFiles = result.removedFiles
    } catch (error) {
      // A purge failure must not undo the delete: the row is already archived
      // and removed from the GUI, so the answer stays 200 and carries a warning
      // the client can surface. The host log keeps the reason.
      ctx.logger?.warn?.(`dsh-next-session-kit: delete purge failed for ${sessionId}: ${messageOf(error)}`)
      warning = 'purge_failed'
    }
    ctx.emit('api-session/removed', sessionId)
    if (warning === null) {
      ctx.logger?.info?.(`dsh-next-session-kit: purged ${sessionId} (${removedDirs} directory(ies), ${removedFiles} file(s))`)
    }
    sendJson(res, 200, warning === null
      ? { ok: true, removedDirs, removedFiles }
      : { ok: true, removedDirs, removedFiles, warning })
  } catch (error) {
    ctx.logger?.warn?.(`dsh-next-session-kit: delete failed: ${messageOf(error)}`)
    sendJson(res, 500, { ok: false, error: 'delete_failed', message: messageOf(error) })
  }
  }
}

/** The delete route handler production registers. */
const handleDelete = createDeleteHandler()

/** Loaded `@deepseek-ai/dsh-session` copies, resolved once per process. */
let sessionApiModules

/**
 * Every importable copy of the host's session package, most likely first.
 * @returns {Promise<object[]>} the loaded module namespaces (may be empty).
 */
async function loadSessionApis() {
  sessionApiModules ??= (async () => {
    const modules = []
    for (const root of candidateRoots()) {
      const url = resolveEntryUrl(root, '@deepseek-ai/dsh-session')
      if (url === null) continue
      try {
        modules.push(await import(url))
      } catch {
        // A tree that cannot be imported simply does not serve this specifier.
      }
    }
    return modules
  })()
  return sessionApiModules
}

/**
 * The host's OWN `@deepseek-ai/dsh-session` module for one live Session.
 *
 * Identity is load-bearing, not a nicety: `appendPluginRecord` calls
 * `session.#appendRecord(...)`, and a private member is only reachable from the
 * class that declared it. `instanceof` is exactly that test, and it passes only
 * for the copy the host itself used (the same resolved file URL shares one ESM
 * module instance).
 * @param {object} session - the live session a record will be appended to.
 * @returns {Promise<object|undefined>} the module, or undefined when no loaded
 *   tree owns this session's class.
 */
async function hostSessionApi(session) {
  for (const module of await loadSessionApis()) {
    if (typeof module.appendPluginRecord !== 'function') continue
    if (typeof module.Session !== 'function') continue
    if (session instanceof module.Session) return module
  }
  return undefined
}

/** Lazily loaded `@deepseek-ai/dsh-compaction` (the tool-pairing edge checks). */
let compactionApiPromise

/**
 * The host's compaction package, when one of its trees is importable.
 * @returns {Promise<object|undefined>} the module namespace, or undefined.
 */
async function hostCompactionApi() {
  compactionApiPromise ??= loadHostModule('@deepseek-ai/dsh-compaction')
  const { module } = await compactionApiPromise
  return module ?? undefined
}

/**
 * Build the seams `lib/turns.js` and `lib/assistant-edit.js` append through.
 *
 * The balance checks prefer the host's own `toolPairingBalancedBefore/After`
 * (`dsh-compaction` `src/index.ts:18`) and fall back to the faithful local fold
 * in `lib/turns.js`, which is also what the unit tests drive.
 *
 * `appendRecord` is undefined when the host's own `@deepseek-ai/dsh-session`
 * module cannot be loaded: `appendPluginRecord` ends in a private member of
 * the host's `Session` class, so only that exact module instance may append.
 * `deleteTurn` treats a missing record seam as "no badge" and still removes
 * the turn from the model context; `editAssistant` cannot work without it.
 * @param ctx - host context.
 * @param session - the live session being mutated.
 * @returns the seams (appendRecord may be undefined).
 */
async function appendSeams(ctx, session) {
  const api = await hostSessionApi(session)
  const compaction = await hostCompactionApi()
  const meter = serviceOf(ctx, 'tokenMeter')
  const hostBefore = compaction?.toolPairingBalancedBefore
  const hostAfter = compaction?.toolPairingBalancedAfter
  return {
    appendRecord: api === undefined
      ? undefined
      : (target, type, data) => { api.appendPluginRecord(target, type, data) },
    balancedBefore(nodes, cuts, seq) {
      if (typeof hostBefore === 'function') {
        try {
          return hostBefore(session, seq) === true
        } catch {
          // A host fold that disagrees with the local one must not turn a
          // refused delete into a 500; the local fold answers the same question.
        }
      }
      return balancedBefore(nodes, cuts, seq)
    },
    balancedAfter(nodes, cuts, seq) {
      if (typeof hostAfter === 'function') {
        try {
          return hostAfter(session, seq) === true
        } catch {
          // See balancedBefore.
        }
      }
      return balancedAfter(nodes, cuts, seq)
    },
    estimateMessage: typeof meter?.estimateMessage === 'function'
      ? message => meter.estimateMessage(message)
      : undefined,
  }
}

/** Map one turn-delete refusal kind to its HTTP answer. */
const TURN_DELETE_REFUSALS = Object.freeze({
  invalid_turn: [400, 'invalid_turn', 'turn must be a non-negative integer'],
  turn_not_found: [422, 'turn_not_found', 'that turn is not on the model-visible surface'],
  already_deleted: [422, 'already_deleted', 'that turn was already removed from the model context'],
  unbalanced: [422, 'unbalanced', 'that turn would split a tool call from its result'],
  system_head: [422, 'system_head', 'the system prompt cannot be deleted'],
})

/**
 * Delete one turn from the model context of a live session.
 * @param ctx - host context.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 */
async function handleDeleteTurn(ctx, req, res) {
  const payload = await readPayload(req, res)
  if (payload === undefined) return
  const sessionId = requireSessionId(res, payload)
  if (sessionId === undefined) return
  const turn = payload?.turn
  if (!(typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0 && !Object.is(turn, -0))) {
    sendJson(res, 400, { ok: false, error: 'invalid_turn', message: 'turn must be a non-negative integer' })
    return
  }
  try {
    const session = liveSession(ctx, sessionId)
    if (session === undefined) {
      sendJson(res, 404, { ok: false, error: 'session_not_live', message: '该会话不在运行中，无法修改模型上下文。' })
      return
    }
    if (sessionRunning(ctx, sessionId)) {
      sendJson(res, 409, { ok: false, error: 'session_running', message: '该会话正在运行，请先停止后再删除。' })
      return
    }
    // Refuse cheaply before touching the host module loader: a turn that is
    // absent, already replaced, or would split a tool pair never needs a log.
    const nodes = [...session.surface.nodes]
    const plan = planTurnDelete({ turn, nodes, events: session.snapshotEvents() })
    if (plan.kind !== 'ok') {
      const [status, error, message] = TURN_DELETE_REFUSALS[plan.kind] ?? TURN_DELETE_REFUSALS.invalid_turn
      sendJson(res, status, { ok: false, error, message })
      return
    }
    const deps = await appendSeams(ctx, session)
    const result = deleteTurn(session, turn, deps)
    if (result.ok !== true) {
      const [status, error, message] = TURN_DELETE_REFUSALS[result.kind] ?? TURN_DELETE_REFUSALS.invalid_turn
      sendJson(res, status, { ok: false, error, message })
      return
    }
    if (result.recorded === false) {
      // The turn is off the model path either way; only the badge record is
      // missing, so the answer stays 200 and the host log keeps the reason.
      ctx.logger?.warn?.(
        `dsh-next-session-kit: turn ${turn} of ${sessionId} removed from the model context,`
        + ' but its bookkeeping record was not written (the host session module is not reachable)',
      )
    }
    ctx.logger?.info?.(`dsh-next-session-kit: deleted turn ${turn} of ${sessionId} (${result.shadowedSeqs.length} node(s))`)
    sendJson(res, 200, { ok: true, turn: result.turn, shadowedSeqs: result.shadowedSeqs })
  } catch (error) {
    ctx.logger?.warn?.(`dsh-next-session-kit: delete-turn failed: ${messageOf(error)}`)
    sendJson(res, 500, { ok: false, error: 'delete_turn_failed', message: messageOf(error) })
  }
}

/**
 * Record one assistant-reply edit for a live session.
 * @param ctx - host context.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 */
async function handleEditAssistant(ctx, req, res) {
  const payload = await readPayload(req, res)
  if (payload === undefined) return
  const sessionId = requireSessionId(res, payload)
  if (sessionId === undefined) return
  if (payload?.seq === undefined || payload?.seq === null || typeof payload?.text !== 'string') {
    sendJson(res, 400, { ok: false, error: 'bad_request', message: 'seq (number) and text (string) are required' })
    return
  }
  try {
    const session = liveSession(ctx, sessionId)
    if (session === undefined) {
      sendJson(res, 404, { ok: false, error: 'session_not_live', message: '该会话不在运行中，无法修改回复。' })
      return
    }
    if (sessionRunning(ctx, sessionId)) {
      sendJson(res, 409, { ok: false, error: 'session_running', message: '该会话正在运行，请先停止后再修改。' })
      return
    }
    const plan = planAssistantEdit({
      seq: payload.seq,
      text: payload.text,
      nodes: [...session.surface.nodes],
      events: session.snapshotEvents(),
    })
    if (plan.kind === 'invalid_seq') {
      sendJson(res, 400, { ok: false, error: 'invalid_seq', message: 'seq must be a non-negative integer' })
      return
    }
    if (plan.kind === 'invalid_text') {
      sendJson(res, 400, { ok: false, error: 'invalid_text', message: 'text must be 1..20000 characters after trimming' })
      return
    }
    if (plan.kind === 'not_assistant_message') {
      sendJson(res, 422, { ok: false, error: 'not_assistant_message', message: 'that seq is not a current assistant message' })
      return
    }
    const deps = await appendSeams(ctx, session)
    if (deps.appendRecord === undefined) {
      // An assistant edit IS its record; without the host session module there
      // is nothing to write, so this route refuses rather than pretending.
      sendJson(res, 500, {
        ok: false,
        error: 'host_dependency_unavailable',
        message: 'the host session API (appendPluginRecord) is not reachable from this plugin build',
      })
      return
    }
    const result = editAssistantMessage(session, plan.seq, plan.text, deps)
    ctx.logger?.info?.(`dsh-next-session-kit: edited assistant seq ${plan.seq} of ${sessionId}`)
    sendJson(res, 200, { ok: true, seq: result.seq })
  } catch (error) {
    ctx.logger?.warn?.(`dsh-next-session-kit: edit-assistant failed: ${messageOf(error)}`)
    sendJson(res, 500, { ok: false, error: 'edit_assistant_failed', message: messageOf(error) })
  }
}

/**
 * Read the log a records request names: the live cut when the session is live,
 * else a cold-capable observation (`dsh-session-query` `observeSession`,
 * `src/index.ts:140-145`).
 * @param ctx - host context.
 * @param sessionId - the validated session id.
 * @returns {Promise<readonly object[]|undefined>} the events, or undefined when
 *   neither a live session nor a stored log exists.
 */
async function readSessionEvents(ctx, sessionId) {
  const live = liveSession(ctx, sessionId)
  if (live !== undefined) return live.snapshotEvents()
  const query = serviceOf(ctx, 'sessionQuery')
  if (query === undefined || typeof query.observeSession !== 'function') return undefined
  let observation
  try {
    observation = await query.observeSession(sessionId)
  } catch {
    // `SESSION_QUERY_SESSION_NOT_FOUND` (and any backend failure): the route
    // answers 404, and the message stays out of the response.
    return undefined
  }
  try {
    return observation.events
  } finally {
    // A prepared observation is a leased, pinned cold cut; releasing it lets the
    // reader evict it.
    observation[Symbol.dispose]?.()
  }
}

/**
 * This plugin's bookkeeping records for one session.
 * @param ctx - host context.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 */
async function handleRecords(ctx, req, res) {
  let sessionId
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    sessionId = requireSessionId(res, { sessionId: url.searchParams.get('sessionId') ?? undefined })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'bad_request', message: messageOf(error) })
    return
  }
  if (sessionId === undefined) return
  try {
    const events = await readSessionEvents(ctx, sessionId)
    if (events === undefined) {
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return
    }
    sendJson(res, 200, { ok: true, ...readRecords(events) })
  } catch (error) {
    ctx.logger?.warn?.(`dsh-next-session-kit: records failed: ${messageOf(error)}`)
    sendJson(res, 500, { ok: false, error: 'records_failed', message: messageOf(error) })
  }
}

/**
 * Copy one session into another workspace.
 *
 * The copy itself lives in `lib/move.js` (copy a seeded child, attach it to the
 * target workspace, verify, then archive and purge the original); this handler
 * only resolves the target directory and maps the failure vocabulary.
 * @param ctx - host context.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 */
async function handleMove(ctx, req, res) {
  const payload = await readPayload(req, res)
  if (payload === undefined) return
  const sessionId = requireSessionId(res, payload)
  if (sessionId === undefined) return
  const targetWorkspaceId = payload?.targetWorkspaceId
  if (typeof targetWorkspaceId !== 'string' || targetWorkspaceId.length === 0) {
    sendJson(res, 400, { ok: false, error: 'target_not_found', message: 'targetWorkspaceId must name a workspace' })
    return
  }
  try {
    const registry = serviceOf(ctx, 'workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') {
      sendJson(res, 500, { ok: false, error: 'registry_unavailable', message: 'workspace registry is unavailable' })
      return
    }
    // `list()` is the durable, synchronous registry projection
    // (`dsh-workspace` `src/index.ts:302-316`), so this costs no storage read.
    const target = registry.list().find(workspace => workspace?.id === targetWorkspaceId)
    if (target === undefined || typeof target.path !== 'string') {
      sendJson(res, 400, { ok: false, error: 'target_not_found', message: `no workspace "${targetWorkspaceId}"` })
      return
    }
    const { moveSession } = await import('./move.js')
    const result = await moveSession(ctx, { sessionId, targetPath: target.path })
    ctx.logger?.info?.(`dsh-next-session-kit: moved ${sessionId} to ${target.path} as ${result.newSessionId}`)
    sendJson(res, 200, { ok: true, newSessionId: result.newSessionId })
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : undefined
    if (code === 'invalid') {
      sendJson(res, 400, { ok: false, error: 'invalid', message: messageOf(error) })
      return
    }
    if (code === 'running') {
      sendJson(res, 409, { ok: false, error: 'session_running', message: messageOf(error) })
      return
    }
    if (code === 'target_not_found' || code === 'same_workspace') {
      sendJson(res, 400, { ok: false, error: code, message: messageOf(error) })
      return
    }
    ctx.logger?.warn?.(`dsh-next-session-kit: move failed: ${messageOf(error)}`)
    sendJson(res, 500, { ok: false, error: 'move_failed', message: messageOf(error) })
  }
}

/**
 * The one route table: method, exact `/api` path, and the handler behind it.
 * Paths are absolute for registration; the browser addresses the same routes
 * document-relatively (`api/dsh-next-session-kit/...`), the convention the
 * shipped `dsh-session-log-export` routes document in `src/routes.ts`.
 */
export const ROUTES = Object.freeze([
  Object.freeze({ method: 'POST', path: DELETE_ROUTE, handler: handleDelete }),
  Object.freeze({ method: 'POST', path: DELETE_TURN_ROUTE, handler: handleDeleteTurn }),
  Object.freeze({ method: 'POST', path: EDIT_ASSISTANT_ROUTE, handler: handleEditAssistant }),
  Object.freeze({ method: 'GET', path: RECORDS_ROUTE, handler: handleRecords }),
  Object.freeze({ method: 'POST', path: MOVE_ROUTE, handler: handleMove }),
])

/**
 * Present one Fetch `Request` to a handler written against node's
 * `(req, res)` pair, and collect its answer back into a `Response`.
 *
 * The handlers keep the node shape because that is what the unit tests drive
 * and what the original `webServer` registration used; this adapter is the
 * only place that knows about the Fetch carrier.
 * @param request - the authenticated Fetch request for one exact route.
 * @returns the shimmed `req`/`res` pair plus the collector.
 */
function nodeShims(request) {
  const url = new URL(request.url)
  const bodyPromise = request.arrayBuffer()
  const headers = {}
  for (const [key, value] of request.headers.entries()) headers[key] = value
  const req = {
    method: request.method,
    url: url.pathname + url.search,
    headers,
    // `readJsonBody` iterates the request body.
    async *[Symbol.asyncIterator]() {
      const bytes = new Uint8Array(await bodyPromise)
      if (bytes.byteLength > 0) yield Buffer.from(bytes)
    },
  }
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    headers: {},
    body: '',
    writeHead(status, extra) {
      this.statusCode = status
      this.headersSent = true
      if (extra !== undefined) Object.assign(this.headers, extra)
      return this
    },
    end(chunk) {
      if (chunk !== undefined) this.body = String(chunk)
      this.writableEnded = true
      return this
    },
  }
  return { req, res }
}

/**
 * Run one route over an authenticated Fetch request and answer a Response.
 * Admission already happened in the `connection` carrier: only owner peers
 * reach an exact route, so no second fence is applied here.
 * @param ctx - host context.
 * @param {{ method: string, path: string, handler: Function }} route - the route.
 * @param request - the Fetch request.
 * @returns the Fetch response.
 */
async function serveRoute(ctx, route, request) {
  const { req, res } = nodeShims(request)
  if (request.method !== route.method) {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: `use ${route.method}` })
  } else {
    try {
      await route.handler(ctx, req, res)
    } catch (error) {
      // Every handler catches its own failures; this is the last line that keeps
      // one from becoming an unhandled rejection.
      ctx.logger?.warn?.(`dsh-next-session-kit: ${route.path} failed: ${messageOf(error)}`)
      if (res.headersSent !== true && res.writableEnded !== true) {
        sendJson(res, 500, { ok: false, error: 'internal_error', message: messageOf(error) })
      }
    }
  }
  const answerHeaders = { ...res.headers }
  if (res.body === '' && res.statusCode !== 204) answerHeaders['content-type'] = answerHeaders['content-type'] ?? 'application/json; charset=utf-8'
  return new Response(res.body, { status: res.statusCode, headers: answerHeaders })
}

/**
 * Host plugin body: one route table behind the row actions.
 * @param ctx - plugin context carrying the `connection` and `sessions` services.
 */
export function apply(ctx) {
  // The message projection that makes recorded assistant edits model-visible.
  // Registered once per plugin fiber: `registerMessageProjection` refuses a
  // second definition for the same event type (`dsh-session`
  // `src/index.ts:1161-1169`), and live sessions, cold restores, and forks all
  // borrow it from the store.
  ctx.inject(['sessions'], (sessionCtx) => {
    const store = serviceOf(sessionCtx, 'sessions')
    if (store === undefined || typeof store.registerMessageProjection !== 'function') return
    sessionCtx.effect(() => {
      const dispose = store.registerMessageProjection(assistantEditProjection)
      return () => { void dispose() }
    }, 'dsh-next-session-kit: assistant-edit projection')
  })

  // Exact routes on the shared `/api` channel. `connection.fetch.register`
  // returns a disposer per route and applies DSH's own trust/authentication
  // policy before the handler runs, so this plugin never hand-rolls a fence.
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = serviceOf(connectionCtx, 'connection')
    if (connection === undefined || connection.fetch === undefined || typeof connection.fetch.register !== 'function') {
      ctx.logger?.warn?.('dsh-next-session-kit: the connection service exposes no fetch registry; routes are unavailable')
      return
    }
    connectionCtx.effect(() => {
      const disposers = ROUTES.map(route => connection.fetch.register({
        path: route.path,
        methods: [route.method],
        requestBody: 'buffered',
        fetch: (request) => serveRoute(connectionCtx, route, request),
      }))
      return () => {
        for (const dispose of disposers) void dispose()
      }
    }, 'dsh-next-session-kit: api routes')
  })
}
