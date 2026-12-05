// Tests for the client-facing record view (lib/turns.js readRecords) and the
// records / move routes: grouping, the live-vs-cold read path, and the move
// route's target resolution.
//
// Run with: node --test   (not `node --test test/`, which fails on this Node)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ASSISTANT_EDIT_RECORD_TYPE,
  TURN_DELETE_RECORD_TYPE,
  readRecords,
} from '../lib/turns.js'
import { MOVE_ROUTE, RECORDS_ROUTE, apply } from '../lib/index.js'

/** Build one contiguous fake log from `[type, data]` pairs. */
function log(rows) {
  return rows.map(([type, data], seq) => ({ type, seq, time: 1000 + seq, data }))
}

/** One assistant message event payload. */
function assistantEvent(turn, text) {
  return {
    turn,
    step: 0,
    message: {
      id: `asst-${turn}`,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    },
    stream: [],
  }
}

/** The conversation the record grouping runs over. */
function conversation() {
  return log([
    ['turn/start', { turn: 0 }], // 0
    ['user/message', { id: 'u0', role: 'user', content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } }], // 1
    ['assistant/message', assistantEvent(0, 'a0')], // 2
    ['turn/end', { turn: 0, reason: 'stop' }], // 3
    ['turn/start', { turn: 1 }], // 4
    ['user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } }], // 5
    ['assistant/message', assistantEvent(1, 'a1')], // 6
    ['turn/end', { turn: 1, reason: 'stop' }], // 7
  ])
}

/** One committed edit record event. */
function editRecord(at, seq, text, time) {
  return {
    type: ASSISTANT_EDIT_RECORD_TYPE,
    seq: at,
    time,
    ignorable: true,
    data: { seq, content: [{ type: 'text', text }], time },
  }
}

/** One committed turn-delete record event. */
function deleteRecord(at, turn, shadowedSeqs, time) {
  return {
    type: TURN_DELETE_RECORD_TYPE,
    seq: at,
    time,
    ignorable: true,
    data: { turn, shadowedSeqs, time },
  }
}

test('readRecords reports nothing for a log without this plugin\'s records', () => {
  assert.deepEqual(readRecords(conversation()), { edits: [], editHistory: [], deletedTurns: [] })
})

test('readRecords groups edits by target (newest wins) and keeps the full history', () => {
  const events = [
    ...conversation(),
    editRecord(8, 2, 'first', 100),
    editRecord(9, 6, 'other', 150),
    editRecord(10, 2, 'second', 200),
  ]
  const records = readRecords(events)
  assert.deepEqual(records.editHistory, [
    { seq: 2, time: 100, text: 'first' },
    { seq: 6, time: 150, text: 'other' },
    { seq: 2, time: 200, text: 'second' },
  ])
  // One entry per target, newest text, with the target message's turn.
  assert.deepEqual(records.edits, [
    { seq: 2, turn: 0, time: 200, text: 'second' },
    { seq: 6, turn: 1, time: 150, text: 'other' },
  ])
})

test('readRecords lists deleted turns with their shadowed seqs', () => {
  const events = [
    ...conversation(),
    deleteRecord(8, 0, [1, 2], 300),
    deleteRecord(9, 1, [5, 6], 400),
  ]
  assert.deepEqual(readRecords(events).deletedTurns, [
    { turn: 0, shadowedSeqs: [1, 2], time: 300 },
    { turn: 1, shadowedSeqs: [5, 6], time: 400 },
  ])
})

test('readRecords ignores a record that is not marked ignorable or is malformed', () => {
  const events = conversation()
  // A `plugin:` record must be `ignorable` (dsh-session appends it that way);
  // anything else is not a record of ours.
  events.push({ type: ASSISTANT_EDIT_RECORD_TYPE, seq: 8, time: 1, data: { seq: 2, content: [{ type: 'text', text: 'x' }], time: 1 } })
  // Malformed payloads are skipped rather than thrown at a read-only route.
  events.push({ type: ASSISTANT_EDIT_RECORD_TYPE, seq: 9, time: 1, ignorable: true, data: { seq: 'x', content: [] } })
  events.push({ type: TURN_DELETE_RECORD_TYPE, seq: 10, time: 1, ignorable: true, data: { turn: 'x' } })
  assert.deepEqual(readRecords(events), { edits: [], editHistory: [], deletedTurns: [] })
})

/** One fake HTTP request. */
function fakeRequest({ method = 'GET', body, url = RECORDS_ROUTE, headers = {} } = {}) {
  return {
    method,
    url,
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
    text: '',
    writeHead(status) { this.statusCode = status },
    end(chunk) {
      if (chunk !== undefined) this.text += String(chunk)
      settle(this)
    },
  }
  return { res, done }
}

/**
 * Activate the host plugin against a fake Cordis context.
 * @param {{ sessions?: Map<string, object>, observation?: { events: object[] },
 *   workspaces?: Array<{ id: string, path: string }>, strictSessionId?: string }} [options]
 *   the live sessions, the cold observation, the workspace list, and the one id
 *   a cold read may succeed for.
 * @returns the registered routes and the observed ids / disposals.
 */
function fakeHost(options = {}) {
  const {
    sessions = new Map(),
    observation,
    workspaces,
    strictSessionId = 'session-stored',
  } = options
  const routes = []
  const observed = []
  const disposed = []
  const ctx = {
    webServer: { register(candidate) { routes.push(candidate); return () => {} } },
    get(name) {
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') {
        return { get: id => sessions.get(id), registerMessageProjection: () => async () => {} }
      }
      if (name === 'sessionQuery') {
        return {
          async observeSession(id) {
            observed.push(id)
            if (observation === undefined || id !== strictSessionId) throw new Error('SESSION_QUERY_SESSION_NOT_FOUND')
            return {
              source: 'prepared',
              events: observation.events,
              [Symbol.dispose]() { disposed.push(id) },
            }
          },
        }
      }
      if (name === 'workspaceRegistry' && workspaces !== undefined) {
        return { list: () => workspaces }
      }
      if (name === 'workspaceRegistry') return { list: () => [] }
      return undefined
    },
    emit() {},
    logger: { info() {}, warn() {} },
    inject(_services, callback) { callback(ctx) },
    effect(body) { body() },
  }
  apply(ctx)
  return { routes, observed, disposed }
}

/** Send one request to one registered route and read its JSON answer. */
async function call(routes, path, request) {
  const route = routes.find(candidate => candidate.path === path)
  assert.ok(route !== undefined, `${path} must be registered`)
  const { res, done } = fakeResponse()
  route.handler(request, res)
  await done
  return { status: res.statusCode, body: res.text === '' ? undefined : JSON.parse(res.text) }
}

test('the records route reads a live session\'s log', async () => {
  const events = [...conversation(), editRecord(8, 2, 'edited', 500), deleteRecord(9, 1, [5, 6], 600)]
  const session = { id: 'session-live-1', snapshotEvents: () => events, surface: { nodes: [1, 2, 5, 6] } }
  const { routes, observed } = fakeHost({ sessions: new Map([['session-live-1', session]]) })

  const answer = await call(routes, RECORDS_ROUTE, fakeRequest({
    url: `${RECORDS_ROUTE}?sessionId=session-live-1`,
  }))
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body, {
    ok: true,
    edits: [{ seq: 2, turn: 0, time: 500, text: 'edited' }],
    editHistory: [{ seq: 2, time: 500, text: 'edited' }],
    deletedTurns: [{ turn: 1, shadowedSeqs: [5, 6], time: 600 }],
  })
  // A live cut is read without preparing a cold observation.
  assert.deepEqual(observed, [])
})

test('the records route falls back to a cold observation and disposes it', async () => {
  const events = [...conversation(), editRecord(8, 6, 'edited cold', 700)]
  const { routes, observed, disposed } = fakeHost({ observation: { events } })

  const answer = await call(routes, RECORDS_ROUTE, fakeRequest({
    url: `${RECORDS_ROUTE}?sessionId=session-stored`,
  }))
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.edits, [{ seq: 6, turn: 1, time: 700, text: 'edited cold' }])
  assert.deepEqual(observed, ['session-stored'])
  assert.deepEqual(disposed, ['session-stored'])
})

test('the records route answers 404 when neither a live nor a stored log exists', async () => {
  const { routes } = fakeHost()
  const answer = await call(routes, RECORDS_ROUTE, fakeRequest({ url: `${RECORDS_ROUTE}?sessionId=session-absent-2` }))
  assert.equal(answer.status, 404)
  assert.deepEqual(answer.body, { ok: false, error: 'not_found' })

  const missing = await call(routes, RECORDS_ROUTE, fakeRequest({ url: RECORDS_ROUTE }))
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error, 'invalid_session_id')

  const unsafe = await call(routes, RECORDS_ROUTE, fakeRequest({ url: `${RECORDS_ROUTE}?sessionId=..%2Fx` }))
  assert.equal(unsafe.status, 400)
  assert.equal(unsafe.body.error, 'invalid_session_id')
})

test('the records route rejects a non-GET request with 405', async () => {
  const { routes } = fakeHost()
  const answer = await call(routes, RECORDS_ROUTE, fakeRequest({
    method: 'POST',
    url: `${RECORDS_ROUTE}?sessionId=session-stored`,
  }))
  assert.equal(answer.status, 405)
})

test('the move route resolves the target workspace before copying', async () => {
  const { routes } = fakeHost({ workspaces: [{ id: 'ws-1', path: 'C:\\work' }] })

  const unknown = await call(routes, MOVE_ROUTE, fakeRequest({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-live-1', targetWorkspaceId: 'ws-ghost' }),
  }))
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.ok, false)
  assert.equal(unknown.body.error, 'target_not_found')

  const missingTarget = await call(routes, MOVE_ROUTE, fakeRequest({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-live-1' }),
  }))
  assert.equal(missingTarget.status, 400)
  assert.equal(missingTarget.body.error, 'target_not_found')

  const badId = await call(routes, MOVE_ROUTE, fakeRequest({
    method: 'POST',
    body: JSON.stringify({ sessionId: 'a/b', targetWorkspaceId: 'ws-1' }),
  }))
  assert.equal(badId.status, 400)
  assert.equal(badId.body.error, 'invalid_session_id')

  // A wrong method never reaches the handler.
  const wrongMethod = await call(routes, MOVE_ROUTE, fakeRequest({
    method: 'GET',
    url: MOVE_ROUTE,
  }))
  assert.equal(wrongMethod.status, 405)
})
