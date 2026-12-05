// Tests for assistant-reply edits (lib/assistant-edit.js) and the edit route:
// replacing text without losing a tool-call block, last-edit-wins, the record
// shape, and the route's refusals.
//
// Run with: node --test   (not `node --test test/`, which fails on this Node)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ASSISTANT_EDIT_RECORD_TYPE,
  assistantEditProjection,
  editAssistantMessage,
  planAssistantEdit,
  replaceAssistantText,
} from '../lib/assistant-edit.js'
import { MAX_EDIT_TEXT_LENGTH, readRecords } from '../lib/turns.js'
import { EDIT_ASSISTANT_ROUTE, apply } from '../lib/index.js'

/** One assistant message event payload with a text block, a thinking block, and calls. */
function assistantEvent(turn, text, calls = []) {
  return {
    turn,
    step: 0,
    message: {
      id: `asst-${turn}`,
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'plan' },
        { type: 'text', text },
        ...calls.map(callId => ({ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' })),
      ],
      source: { kind: 'model', provider: 'p', model: 'm' },
    },
    stream: [],
  }
}

/** Build one contiguous fake log from `[type, data]` pairs. */
function log(rows) {
  return rows.map(([type, data], seq) => ({ type, seq, time: 1000 + seq, data }))
}

/** The conversation the projection tests fold over. */
function conversation() {
  return log([
    ['turn/start', { turn: 0 }], // 0
    ['user/message', { id: 'u0', role: 'user', content: [{ type: 'text', text: 'do it' }], source: { kind: 'user' } }], // 1
    ['assistant/message', assistantEvent(0, 'original reply', ['call-1'])], // 2
    ['tool/result', {
      turn: 0,
      step: 0,
      message: {
        id: 'tr-1',
        role: 'tool',
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'done' }],
        isError: false,
      },
    }], // 3
  ])
}

/** The projection context for the log above at its own tail. */
function contextOf(events, nodes, messages = new Map()) {
  return { nodes, events, baseSeq: 0, messages }
}

/** One committed edit record event. */
function editRecord(seqAt, seq, text, time = 5) {
  return {
    type: ASSISTANT_EDIT_RECORD_TYPE,
    seq: seqAt,
    time,
    ignorable: true,
    data: { seq, content: [{ type: 'text', text }], time },
  }
}

test('replaceAssistantText swaps text and keeps non-text blocks in order', () => {
  const content = [
    { type: 'text', text: 'one' },
    { type: 'thinking', text: 'why' },
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
    { type: 'text', text: 'two' },
  ]
  const replaced = replaceAssistantText(content, 'edited')
  assert.deepEqual(replaced, [
    { type: 'text', text: 'edited' },
    { type: 'thinking', text: 'why' },
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
  ])
  // The input is untouched.
  assert.equal(content[0].text, 'one')
  // A message with no text block gains one at the end.
  assert.deepEqual(
    replaceAssistantText([{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }], 'edited'),
    [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }, { type: 'text', text: 'edited' }],
  )
  assert.deepEqual(replaceAssistantText([], 'edited'), [{ type: 'text', text: 'edited' }])
})

test('planAssistantEdit trims, bounds, and requires a current assistant node', () => {
  const events = conversation()
  const nodes = [1, 2, 3]
  assert.deepEqual(
    planAssistantEdit({ seq: 2, text: '  hi  ', nodes, events }),
    { kind: 'ok', seq: 2, text: 'hi' },
  )
  assert.deepEqual(planAssistantEdit({ seq: 2, text: '   ', nodes, events }), { kind: 'invalid_text' })
  assert.deepEqual(planAssistantEdit({ seq: 2, text: 'x'.repeat(MAX_EDIT_TEXT_LENGTH + 1), nodes, events }), { kind: 'invalid_text' })
  assert.equal(planAssistantEdit({ seq: 2, text: 'x'.repeat(MAX_EDIT_TEXT_LENGTH), nodes, events }).kind, 'ok')
  // Not an assistant message, not a surface node, not a seq at all.
  assert.deepEqual(planAssistantEdit({ seq: 1, text: 'hi', nodes, events }), { kind: 'not_assistant_message' })
  assert.deepEqual(planAssistantEdit({ seq: 3, text: 'hi', nodes, events }), { kind: 'not_assistant_message' })
  assert.deepEqual(planAssistantEdit({ seq: 2, text: 'hi', nodes: [1, 3], events }), { kind: 'not_assistant_message' })
  assert.deepEqual(planAssistantEdit({ seq: 2.5, text: 'hi', nodes, events }), { kind: 'invalid_seq' })
})

test('editAssistantMessage appends one record carrying the edited text', () => {
  const records = []
  const deps = {
    appendRecord(session, type, data) {
      records.push({ session, type, data })
    },
    now: () => 4242,
  }
  const session = { id: 's1' }
  assert.deepEqual(editAssistantMessage(session, 2, 'edited reply', deps), { ok: true, seq: 2 })
  assert.deepEqual(records, [{
    session,
    type: ASSISTANT_EDIT_RECORD_TYPE,
    data: { seq: 2, content: [{ type: 'text', text: 'edited reply' }], time: 4242 },
  }])
})

test('the projection replaces text and keeps the tool-call block', () => {
  const events = conversation()
  const messages = assistantEditProjection.project(editRecord(4, 2, 'edited reply'), contextOf(events, [1, 2, 3]))
  const message = messages.get(2)
  assert.ok(message !== undefined)
  // Identity and role survive; only the text changed.
  assert.equal(message.id, events[2].data.message.id)
  assert.equal(message.role, 'assistant')
  assert.deepEqual(message.content, [
    { type: 'thinking', text: 'plan' },
    { type: 'text', text: 'edited reply' },
    { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' },
  ])
  // The durable event never changes.
  assert.equal(events[2].data.message.content[1].text, 'original reply')
  // A single-entry map keyed by the original seq.
  assert.equal(messages.size, 1)
})

test('the last edit record for one seq wins', () => {
  const events = conversation()
  const nodes = [1, 2, 3]
  const first = assistantEditProjection.project(editRecord(4, 2, 'first'), contextOf(events, nodes))
  const second = assistantEditProjection.project(editRecord(5, 2, 'second'), contextOf(events, nodes, first))
  assert.equal(second.get(2).content[1].text, 'second')
  // A second edit composes onto the first projection, so it does not resurrect
  // any block the first one dropped.
  const third = assistantEditProjection.project(editRecord(6, 2, 'third'), contextOf(events, nodes, second))
  assert.equal(third.get(2).content.filter(block => block.type === 'text').length, 1)
  assert.equal(third.get(2).content[1].text, 'third')
})

test('the projection ignores a target that is no longer a current node', () => {
  const events = conversation()
  // The turn was deleted after the edit record was written: the node is gone
  // from the surface, and the record must stay inert rather than unreadable.
  const messages = assistantEditProjection.project(editRecord(4, 2, 'edited'), contextOf(events, [1, 3]))
  assert.equal(messages.size, 0)
  // A record aimed at a non-assistant node is inert too.
  assert.equal(assistantEditProjection.project(editRecord(4, 1, 'edited'), contextOf(events, [1, 2, 3])).size, 0)
})

test('the projection rejects a payload this plugin did not write', () => {
  const events = conversation()
  const context = contextOf(events, [1, 2, 3])
  assert.throws(
    () => assistantEditProjection.project({ type: ASSISTANT_EDIT_RECORD_TYPE, seq: 9, data: { seq: 2 } }, context),
    /content must be an array/,
  )
  assert.throws(
    () => assistantEditProjection.project({ type: ASSISTANT_EDIT_RECORD_TYPE, seq: 9, data: { seq: 'x', content: [] } }, context),
    /data.seq must be a non-negative safe integer/,
  )
  assert.throws(
    () => assistantEditProjection.project({ type: ASSISTANT_EDIT_RECORD_TYPE, seq: 9, data: { seq: 2, content: [] } }, context),
    /must carry a text block/,
  )
})

test('readRecords groups an edit history and keeps the newest text per seq', () => {
  const events = [...conversation(), editRecord(4, 2, 'first', 100), editRecord(5, 2, 'second', 200)]
  const records = readRecords(events)
  assert.deepEqual(records.editHistory, [
    { seq: 2, time: 100, text: 'first' },
    { seq: 2, time: 200, text: 'second' },
  ])
  assert.deepEqual(records.edits, [{ seq: 2, turn: 0, time: 200, text: 'second' }])
})

/** One fake HTTP request carrying an optional JSON body. */
function fakeRequest({ method = 'POST', body, url = EDIT_ASSISTANT_ROUTE, headers = {} } = {}) {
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
 * @param {{ sessions?: Map<string, object>, rejection?: 401|403, projections?: object[] }} [options]
 *   the live sessions, the connection verdict, and the projection registration spy.
 * @returns the registered routes.
 */
function fakeHost(options = {}) {
  const { sessions = new Map(), rejection, projections = [] } = options
  const routes = []
  const ctx = {
    webServer: { register(candidate) { routes.push(candidate); return () => {} } },
    get(name) {
      if (name === 'connection') return { requestRejection: () => rejection }
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') {
        return {
          get: id => sessions.get(id),
          registerMessageProjection(projection) {
            projections.push(projection)
            return async () => {}
          },
        }
      }
      return undefined
    },
    emit() {},
    logger: { info() {}, warn() {} },
    inject(_services, callback) { callback(ctx) },
    effect(body) { body() },
  }
  apply(ctx)
  return { routes, projections }
}

/** POST one JSON body to the edit route and read its answer. */
async function postEdit(routes, body) {
  const route = routes.find(candidate => candidate.path === EDIT_ASSISTANT_ROUTE)
  assert.ok(route !== undefined, 'the edit-assistant route must be registered')
  const { res, done } = fakeResponse()
  route.handler(fakeRequest({ body: JSON.stringify(body) }), res)
  await done
  return { status: res.statusCode, body: res.text === '' ? undefined : JSON.parse(res.text) }
}

/** A minimal live session object good enough for the route's pre-checks. */
function fakeLiveSession(events, nodes) {
  return {
    id: 'session-live',
    snapshotEvents: () => events,
    surface: { nodes },
    append() { throw new Error('this test must not append') },
  }
}

test('apply registers the assistant-edit message projection once', () => {
  const { projections } = fakeHost()
  assert.equal(projections.length, 1)
  assert.equal(projections[0].type, ASSISTANT_EDIT_RECORD_TYPE)
  assert.equal(typeof projections[0].project, 'function')
})

test('the edit route validates before it touches the host session API', async () => {
  const events = conversation()
  const session = fakeLiveSession(events, [1, 2, 3])
  const { routes } = fakeHost({ sessions: new Map([['session-live', session]]) })

  assert.deepEqual(await postEdit(routes, { sessionId: 'session-live', seq: 2, text: '   ' }), {
    status: 400,
    body: { ok: false, error: 'invalid_text', message: 'text must be 1..20000 characters after trimming' },
  })
  const notAssistant = await postEdit(routes, { sessionId: 'session-live', seq: 1, text: 'hi' })
  assert.equal(notAssistant.status, 422)
  assert.equal(notAssistant.body.error, 'not_assistant_message')

  const notLive = await postEdit(routes, { sessionId: 'session-absent-1', seq: 2, text: 'hi' })
  assert.equal(notLive.status, 404)
  assert.equal(notLive.body.error, 'session_not_live')

  const badId = await postEdit(routes, { sessionId: '../x', seq: 2, text: 'hi' })
  assert.equal(badId.status, 400)
  assert.equal(badId.body.error, 'invalid_session_id')

  const missing = await postEdit(routes, { sessionId: 'session-live', seq: 2 })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error, 'bad_request')
})

test('the edit route refuses a running session with 409', async () => {
  const events = conversation()
  const session = fakeLiveSession(events, [1, 2, 3])
  const routes = []
  const ctx = {
    webServer: { register(candidate) { routes.push(candidate); return () => {} } },
    get(name) {
      if (name === 'connection') return { requestRejection: () => undefined }
      if (name === 'agents') return { get: () => ({ status: 'running' }) }
      if (name === 'sessions') return { get: () => session, registerMessageProjection: () => async () => {} }
      return undefined
    },
    emit() {},
    logger: { info() {}, warn() {} },
    inject(_services, callback) { callback(ctx) },
    effect(body) { body() },
  }
  apply(ctx)
  const answer = await postEdit(routes, { sessionId: 'session-live', seq: 2, text: 'hi' })
  assert.equal(answer.status, 409)
  assert.equal(answer.body.error, 'session_running')
})
