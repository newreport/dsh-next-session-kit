// dsh-next-session-kit — node half (host plugin).
//
// Permanently deletes ONE archived session from the web GUI. The browser half
// (lib/client.js) adds the confirmed row action; this half owns the destructive
// step over one same-origin route:
//
//   POST /_dsh/dsh-next-session-kit/delete   { "sessionId": "session-…" }
//   → 200 { ok: true, removedDirs: n, removedFiles: m }
//   → 400 { ok: false, error: 'invalid_session_id' | 'bad_request' }
//   → 404 { ok: false, error: 'not_found' }
//   → 409 { ok: false, error: 'session_running' }
//   → 500 { ok: false, error: '…' }
//
// The order is the proven one from `@mcf171/dsh-session-delete` and cannot be
// rearranged: archive first (`workspaceRegistry.archiveSession`, the shipped
// durable hide, which also refuses a session with live activity), then remove
// the log directory and the projection-cache document, then relay
// `api-session/removed` so the row leaves the sidebar at once.
//
// Two deliberate differences from that reference: the removal is narrower
// (a session's log directory plus its own `session_projcache` records only —
// no other storage unit, no `attachments/`, no `cache/request-images/`), and it
// asks the composition's `connection` service for its trust fence
// (`requestRejection`) before doing anything, the way the shipped
// `dsh-host-open-in-app` routes do. That fence is the Host/Origin check plus
// the browser login-token cookie, so the route is not reachable cross-site.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { assertSessionId, purgeSession } from './purge.js'

/** Stable Cordis plugin name (also the package id the client half rides on). */
export const name = 'dsh-next-session-kit'

/** Services this host row needs before it activates. */
export const inject = ['webServer', 'connection']

/** Same-origin route the browser half talks to. */
export const DELETE_ROUTE = '/_dsh/dsh-next-session-kit/delete'

/** Request bodies are one id; anything larger is not this route's traffic. */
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
 * Answer an untrusted/unauthenticated request. The `connection` service owns
 * this decision: its Host/Origin fence defeats DNS rebinding and cross-site
 * calls, and its browser authentication gates every caller.
 * @param ctx - host context.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 * @returns true when the request was rejected and the response is finished.
 */
function rejected(ctx, req, res) {
  const connection = ctx.get('connection')
  if (connection === undefined || typeof connection.requestRejection !== 'function') {
    // Fail closed: without the fence there is no safe way to answer a destructive route.
    sendJson(res, 403, { ok: false, error: 'connection_unavailable' })
    return true
  }
  const rejection = connection.requestRejection({ headers: req.headers })
  if (rejection === undefined) return false
  sendJson(res, rejection, { ok: false, error: rejection === 403 ? 'forbidden' : 'unauthenticated' })
  return true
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

/**
 * One deletion request: archive the session, remove its own local files, and
 * relay the removal so the sidebar drops the row.
 * @param ctx - host context.
 * @param req - the HTTP request.
 * @param res - the HTTP response.
 */
async function handleDelete(ctx, req, res) {
  if (rejected(ctx, req, res)) return
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: 'use POST' })
    return
  }
  let payload
  try {
    payload = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'bad_request', message: error instanceof Error ? error.message : String(error) })
    return
  }
  const sessionId = payload?.sessionId
  if (sessionId === undefined || sessionId === null || (typeof sessionId === 'string' && sessionId.length === 0)) {
    sendJson(res, 400, { ok: false, error: 'invalid_session_id', message: 'sessionId must be a non-empty string' })
    return
  }
  // The same validation the filesystem core applies, answered as HTTP rather
  // than thrown: a hostile or malformed id never reaches the filesystem.
  try {
    assertSessionId(sessionId)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'invalid_session_id', message: error instanceof Error ? error.message : String(error) })
    return
  }
  try {
    // Running turns are refused before anything is touched: deleting the log
    // of a session an agent is appending to would corrupt that session.
    const agents = ctx.get('agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (agent?.status === 'running') {
      sendJson(res, 409, { ok: false, error: 'session_running', message: '该会话正在运行，请先停止后再删除。' })
      return
    }
    // Archive first: it is the shipped, durable way to take the row out of the
    // sidebar, and the list is a persistence scan plus live in-memory sessions,
    // so removing the log alone would not make the row stay gone. An already
    // archived id resolves without writing, which keeps a repeat run idempotent.
    const registry = ctx.get('workspaceRegistry')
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
    const result = await purgeSession({ dshHome: dshHome(), sessionId })
    if (!result.found) {
      // Nothing existed at all: no log directory, no cache document. The
      // archive above already removed any row, so this needs no broadcast.
      sendJson(res, 404, { ok: false, error: 'not_found' })
      return
    }
    // The row leaves the GUI through the shipped relay the session controller
    // already uses for disposed sessions.
    ctx.emit('api-session/removed', sessionId)
    ctx.logger?.info?.(`dsh-next-session-kit: purged ${sessionId} (${result.removedDirs} directory(ies), ${result.removedFiles} file(s))`)
    sendJson(res, 200, { ok: true, removedDirs: result.removedDirs, removedFiles: result.removedFiles })
  } catch (error) {
    ctx.logger?.warn?.(`dsh-next-session-kit: delete failed: ${error instanceof Error ? error.message : String(error)}`)
    sendJson(res, 500, { ok: false, error: 'delete_failed', message: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Host plugin body: one same-origin route behind the row action.
 * @param ctx - plugin context carrying the `webServer` and `connection` services.
 */
export function apply(ctx) {
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    webCtx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: DELETE_ROUTE,
        handler: (req, res) => { void handleDelete(webCtx, req, res) },
      })
      return () => dispose()
    }, 'dsh-next-session-kit: web route')
  })
}
