// Tests for the turn core (lib/turns.js): turn-span computation over a node
// list, the refusals, and the prune-then-replace append sequence.
//
// Run with: node --test   (not `node --test test/`, which fails on this Node)
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  TURN_DELETE_MARKER,
  TURN_DELETE_RECORD_TYPE,
  balancedAfter,
  balancedBefore,
  checkpointMessage,
  deleteTurn,
  isCompactionCheckpoint,
  planTurnDelete,
  shadowedTokenCount,
  surfaceNodeTurn,
  toolPairingCuts,
  turnSequence,
} from '../lib/turns.js'
import { DELETE_TURN_ROUTE, apply } from '../lib/index.js'
import { captureRoutes } from './support/host-channel.mjs'

/** One system message event payload. */
function systemEvent(turn = 0) {
  return { turn, step: 0, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'S' }], source: { kind: 'system-prompt' } } }
}

/** One user prompt event payload (a bare UserMessage: no turn field). */
function promptEvent(text) {
  return { id: `user-${text}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/** One assistant message event payload. */
function assistantEvent(turn, text, calls = []) {
  return {
    turn,
    step: 0,
    message: {
      id: `asst-${turn}-${text}`,
      role: 'assistant',
      content: [
        { type: 'text', text },
        ...calls.map(callId => ({ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' })),
      ],
      source: { kind: 'model', provider: 'p', model: 'm' },
    },
    stream: [],
  }
}

/** One tool-result event payload. */
function toolResultEvent(turn, callId) {
  return {
    turn,
    step: 0,
    message: {
      id: `tool-${callId}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    },
  }
}

/**
 * Build one contiguous fake log from `[type, data]` pairs.
 * @param {Array<[string, object]>} rows - event type and data.
 * @returns {object[]} events with contiguous seqs.
 */
function log(rows) {
  return rows.map(([type, data], seq) => ({ type, seq, time: 1000 + seq, data }))
}

/**
 * A three-turn conversation: system prompt, then one prompt + reply per turn.
 * Surface nodes are the message-producing seqs only.
 * @returns {{ events: object[], nodes: number[] }} the log and its surface.
 */
function threeTurnLog() {
  return {
    events: log([
      ['system/message', systemEvent(0)], // 0
      ['turn/start', { turn: 0 }], // 1
      ['user/message', promptEvent('first')], // 2
      ['step/start', { turn: 0, step: 0 }], // 3
      ['assistant/message', assistantEvent(0, 'a0')], // 4
      ['step/end', { turn: 0, step: 0 }], // 5
      ['turn/end', { turn: 0, reason: 'stop' }], // 6
      ['turn/start', { turn: 1 }], // 7
      ['user/message', promptEvent('second')], // 8
      ['step/start', { turn: 1, step: 0 }], // 9
      ['assistant/message', assistantEvent(1, 'a1')], // 10
      ['step/end', { turn: 1, step: 0 }], // 11
      ['turn/end', { turn: 1, reason: 'stop' }], // 12
      ['turn/start', { turn: 2 }], // 13
      ['user/message', promptEvent('third')], // 14
      ['assistant/message', assistantEvent(2, 'a2')], // 15
      ['turn/end', { turn: 2, reason: 'stop' }], // 16
    ]),
    nodes: [0, 2, 4, 8, 10, 14, 15],
  }
}

/**
 * A fake live Session: append records every call and hands back a sequential
 * event, the way `Session.append` returns the committed event.
 * @param {{ events: object[], nodes: number[] }} input - log and surface.
 * @param {Map<number, object>} [derived] - seq → derived message.
 * @returns {object} the fake session plus its append log.
 */
function fakeSession({ events, nodes }, derived = new Map()) {
  const appends = []
  let next = events.length
  return {
    appends,
    snapshotEvents() {
      return events
    },
    surface: { nodes },
    deriveEventMessage(event) {
      return derived.get(event.seq) ?? null
    },
    append(type, data, opts) {
      const event = { type, seq: next, time: 1, data, ...(opts ?? {}) }
      next += 1
      appends.push({ type, data, opts, event })
      return event
    },
  }
}

/** The dependency seam `deleteTurn` appends through, with spies. */
function fakeDeps(overrides = {}) {
  const records = []
  return {
    records,
    appendRecord(session, type, data) {
      records.push({ type, data })
    },
    balancedBefore,
    balancedAfter,
    estimateMessage: () => 100,
    now: () => 777,
    newId: (() => {
      let n = 0
      return () => `id-${++n}`
    })(),
    ...overrides,
  }
}

test('turnSequence gives a prompt the turn its turn/start opened', () => {
  const { events } = threeTurnLog()
  const turns = turnSequence(events)
  assert.equal(turns.length, events.length)
  assert.equal(turns[0], 0)
  // A user/message payload carries no turn field: the boundary decides.
  assert.equal(turns[8], 1)
  assert.equal(turns[14], 2)
  assert.equal(turns[10], 1)
})

test('surfaceNodeTurn excludes compaction checkpoint replacements', () => {
  const { events } = threeTurnLog()
  const turns = turnSequence(events)
  assert.equal(surfaceNodeTurn(events, turns, 8), 1)
  const checkpoint = { type: 'user/message', seq: 99, data: { role: 'user', content: [], source: { kind: 'compact-checkpoint', compactionId: 'c' } } }
  events.push(checkpoint)
  turns.push(1)
  assert.equal(isCompactionCheckpoint(checkpoint), true)
  assert.equal(surfaceNodeTurn(events, turnSequence(events), 99), null)
})

test('the turn span of a three-turn log is that turn\'s surface slice', () => {
  const { events, nodes } = threeTurnLog()
  const plan = planTurnDelete({ turn: 1, nodes, events })
  assert.equal(plan.kind, 'ok')
  assert.equal(plan.start, 8)
  assert.equal(plan.end, 10)
  assert.deepEqual(plan.shadowedSeqs, [8, 10])
  // The span is a surface POSITION span: start and end are the first and last
  // member nodes, and every node between them is shadowed too.
  assert.equal(nodes[plan.startIndex], 8)
  assert.equal(nodes[plan.endIndex], 10)

  const last = planTurnDelete({ turn: 2, nodes, events })
  assert.equal(last.kind, 'ok')
  assert.deepEqual(last.shadowedSeqs, [14, 15])
})

test('the system prompt at surface node 0 is never deletable', () => {
  const { events, nodes } = threeTurnLog()
  assert.deepEqual(planTurnDelete({ turn: 0, nodes, events }), { kind: 'system_head' })
})

test('an absent turn is turn_not_found and a replaced one is already_deleted', () => {
  const { events, nodes } = threeTurnLog()
  assert.deepEqual(planTurnDelete({ turn: 9, nodes, events }), { kind: 'turn_not_found' })
  // After the turn's nodes are spliced out of the surface its events remain in
  // the log: that absence from `nodes` IS "shadowed".
  const withoutTurn1 = nodes.filter(seq => seq !== 8 && seq !== 10)
  assert.deepEqual(
    planTurnDelete({ turn: 1, nodes: withoutTurn1, events }),
    { kind: 'already_deleted' },
  )
  // A non-integer turn is a bad request, not a missing turn.
  assert.deepEqual(planTurnDelete({ turn: -1, nodes, events }), { kind: 'invalid_turn' })
  assert.deepEqual(planTurnDelete({ turn: 1.5, nodes, events }), { kind: 'invalid_turn' })
})

test('tool pairing: a cut is balanced only with every call answered', () => {
  const events = log([
    ['assistant/message', assistantEvent(1, 'a', ['c1', 'c2'])], // 0
    ['tool/result', toolResultEvent(1, 'c1')], // 1
    ['tool/result', toolResultEvent(1, 'c2')], // 2
  ])
  const nodes = [0, 1, 2]
  const cuts = toolPairingCuts({ nodes, events })
  // cuts[i] is the cut BEFORE node i; the last entry is the cut after the tail.
  // Two calls open across both result nodes.
  assert.deepEqual(cuts, [true, false, false, true])
  assert.equal(balancedBefore(nodes, cuts, 0), true)
  assert.equal(balancedAfter(nodes, cuts, 1), false)
  assert.equal(balancedBefore(nodes, cuts, 2), false)
  assert.equal(balancedAfter(nodes, cuts, 2), true)
  // A cut before a seq that is not on the surface cannot be balanced.
  assert.equal(balancedBefore(nodes, cuts, 42), false)
  // A result with no open call is a corrupt surface, not a balanced one.
  assert.equal(toolPairingCuts({ nodes: [1], events: [events[1]] }), null)
})

test('deleting a turn whose span would split a tool pair is refused', () => {
  const events = log([
    ['turn/start', { turn: 0 }], // 0
    ['user/message', promptEvent('go')], // 1
    ['assistant/message', assistantEvent(0, 'a', ['c1', 'c2'])], // 2
    ['tool/result', toolResultEvent(0, 'c1')], // 3
    ['turn/end', { turn: 0, reason: 'cancelled' }], // 4
  ])
  const session = fakeSession({ events, nodes: [1, 2, 3] })
  const deps = fakeDeps()
  assert.deepEqual(deleteTurn(session, 0, deps), { kind: 'unbalanced' })
  assert.equal(session.appends.length, 0, 'a refused turn must not append anything')
  assert.equal(deps.records.length, 0)
})

test('deleteTurn appends the prune event, then the adjacent replacement, then the record', () => {
  const { events, nodes } = threeTurnLog()
  const derived = new Map([
    [8, events[8].data],
    [10, events[10].data.message],
  ])
  const session = fakeSession({ events, nodes }, derived)
  const deps = fakeDeps()

  const result = deleteTurn(session, 1, deps)
  assert.deepEqual(result, { ok: true, turn: 1, shadowedSeqs: [8, 10], recorded: true })
  assert.equal(session.appends.length, 2, 'exactly the shadow price and the replacement')
  assert.equal(deps.records.length, 1)

  // 1. The shadow price: the log-only metering event, naming the exact range.
  const [prune, replacement] = session.appends
  assert.equal(prune.type, 'compaction/prune')
  assert.equal(prune.opts, undefined, 'compaction/prune is log-only: no surfaceOp')
  assert.deepEqual(prune.data.shadowedRange, { start: 8, end: 10 })
  assert.deepEqual(prune.data.shadowedSeqs, [8, 10])
  // Two estimated messages, 100 tokens each.
  assert.equal(prune.data.shadowedTokenCount, 200)

  // 2. The replacement, synchronously adjacent (the token meter consumes the
  // armed claim on the very next event — dsh-token-meter surface-projection).
  assert.equal(replacement.type, 'user/message')
  assert.equal(replacement.event.seq, prune.event.seq + 1)
  assert.deepEqual(replacement.opts.surfaceOp, { op: 'replace', startSeq: 8, endSeq: 10 })
  assert.deepEqual(replacement.opts.sourceEventSeqs, [prune.event.seq, 8, 10])
  assert.equal(replacement.data.role, 'user')
  assert.deepEqual(replacement.data.content, [{ type: 'text', text: TURN_DELETE_MARKER }])
  // A producer-owned kind, never 'plugin' (format v4 message-source admission).
  assert.equal(replacement.data.source.kind, 'compact-checkpoint')
  assert.equal(typeof replacement.data.source.compactionId, 'string')
  assert.equal(typeof replacement.data.id, 'string')

  // 3. The bookkeeping record, ignorable, with the surface seqs it removed.
  assert.deepEqual(deps.records, [{
    type: TURN_DELETE_RECORD_TYPE,
    data: { turn: 1, shadowedSeqs: [8, 10], time: 777 },
  }])
})

test('a second delete of the same turn is already_deleted and appends nothing', () => {
  const { events, nodes } = threeTurnLog()
  const session = fakeSession({ events, nodes }, new Map())
  const deps = fakeDeps()
  assert.equal(deleteTurn(session, 1, deps).ok, true)

  // What the surface looks like after the first delete landed: the replaced
  // range is gone and the replacement node holds that position. Its
  // `compact-checkpoint` source makes it a replacement, never turn content, so
  // it cannot be found and removed a second time.
  const [prune, replacement] = session.appends
  const after = {
    events: [...events, prune.event, replacement.event],
    nodes: [0, 2, 4, replacement.event.seq, 14, 15],
  }
  const second = fakeSession(after, new Map())
  const secondDeps = fakeDeps()
  assert.deepEqual(deleteTurn(second, 1, secondDeps), { kind: 'already_deleted' })
  assert.equal(second.appends.length, 0)
  assert.equal(secondDeps.records.length, 0)
})

test('a missing token meter still declares a shadow price of zero', () => {
  const { events, nodes } = threeTurnLog()
  const session = fakeSession({ events, nodes }, new Map())
  const deps = fakeDeps({ estimateMessage: undefined })
  assert.equal(deleteTurn(session, 1, deps).ok, true)
  assert.equal(session.appends[0].data.shadowedTokenCount, 0)
})

test('a delete still removes the turn when the record seam is absent', () => {
  const { events, nodes } = threeTurnLog()
  const session = fakeSession({ events, nodes }, new Map())
  const deps = fakeDeps()
  delete deps.appendRecord
  const result = deleteTurn(session, 1, deps)
  assert.deepEqual(result, { ok: true, turn: 1, shadowedSeqs: [8, 10], recorded: false })
  assert.equal(session.appends.length, 2, 'the shadow price and the replacement still land')
})

test('shadowedTokenCount sums only derived messages', () => {
  const { events, nodes } = threeTurnLog()
  const derived = new Map([[8, events[8].data]])
  assert.equal(shadowedTokenCount({
    shadowedSeqs: [8, 10],
    events,
    deriveMessage: event => derived.get(event.seq) ?? null,
    estimateMessage: () => 42,
  }), 42)
  assert.equal(shadowedTokenCount({ shadowedSeqs: [8], events, deriveMessage: () => null, estimateMessage: () => 42 }), 0)
  assert.equal(shadowedTokenCount({ shadowedSeqs: [8], events, deriveMessage: () => null }), 0)
  void nodes
})

test('checkpointMessage carries one text block and the compaction source kind', () => {
  const message = checkpointMessage({ id: 'msg-1', text: 'hi', compactionId: 'cmp-1' })
  assert.deepEqual(message, {
    id: 'msg-1',
    role: 'user',
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
  })
  assert.equal(Object.isFrozen(message), true)
})

/** One fake HTTP request carrying a JSON body. */
function fakeRequest(body) {
  return {
    method: 'POST',
    url: DELETE_TURN_ROUTE,
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body), 'utf8')
    },
  }
}

/** One fake HTTP response whose completion is awaitable. */
function fakeResponse() {
  let settle
  const done = new Promise((resolve) => { settle = resolve })
  const res = {
    statusCode: 0,
    headersSent: false,
    text: '',
    writeHead(status) { this.statusCode = status; this.headersSent = true },
    end(chunk) {
      if (chunk !== undefined) this.text += String(chunk)
      settle(this)
    },
  }
  return { res, done }
}

/**
 * Activate the host plugin against a fake context holding one live session.
 * @param {Map<string, object>} sessions - id to fake session.
 * @returns {Promise<Function>} the registered delete-turn route handler.
 */
async function deleteTurnRoute(sessions) {
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') return { get: id => sessions.get(id), registerMessageProjection: () => async () => {} }
      return undefined
    },
    emit() {},
    logger: { info() {}, warn() {} },
    inject(_services, callback) { callback(ctx) },
    effect(body) { body() },
  }
  const { byPath } = captureRoutes(ctx, apply)
  return byPath(DELETE_TURN_ROUTE).handler
}

/** POST one delete-turn body and read its JSON answer. */
async function callDeleteTurn(handler, body) {
  const { res, done } = fakeResponse()
  handler(fakeRequest(body), res)
  await done
  return { status: res.statusCode, body: res.text === '' ? undefined : JSON.parse(res.text) }
}

test('the delete-turn route refuses bad input, a cold session, and an absent turn', async () => {
  const { events, nodes } = threeTurnLog()
  const session = fakeSession({ events, nodes }, new Map())
  const handler = await deleteTurnRoute(new Map([['session-live', session]]))

  const notLive = await callDeleteTurn(handler, { sessionId: 'session-absent-3', turn: 1 })
  assert.equal(notLive.status, 404)
  assert.equal(notLive.body.error, 'session_not_live')

  const badTurn = await callDeleteTurn(handler, { sessionId: 'session-live', turn: -1 })
  assert.equal(badTurn.status, 400)
  assert.equal(badTurn.body.error, 'invalid_turn')

  const head = await callDeleteTurn(handler, { sessionId: 'session-live', turn: 0 })
  assert.equal(head.status, 422)
  assert.equal(head.body.error, 'system_head')

  const absent = await callDeleteTurn(handler, { sessionId: 'session-live', turn: 9 })
  assert.equal(absent.status, 422)
  assert.equal(absent.body.error, 'turn_not_found')

  // Nothing was appended by a refusal.
  assert.equal(session.appends.length, 0)
})

test('the delete-turn route reports the already-deleted turn', async () => {
  const { events, nodes } = threeTurnLog()
  const session = fakeSession({ events, nodes: nodes.filter(seq => seq !== 8 && seq !== 10) }, new Map())
  const handler = await deleteTurnRoute(new Map([['session-live', session]]))
  const answer = await callDeleteTurn(handler, { sessionId: 'session-live', turn: 1 })
  assert.equal(answer.status, 422)
  assert.equal(answer.body.error, 'already_deleted')
})

test('the delete-turn route answers JSON even when the host record API is unreachable', async () => {
  // The happy path needs the host's OWN @deepseek-ai/dsh-session module (its
  // appendPluginRecord reaches a private Session method), which a unit test
  // cannot produce for a fake session. What is asserted here is the contract
  // that survives that: a valid request always gets a JSON answer, and the
  // dependency failure is named rather than thrown.
  const { events, nodes } = threeTurnLog()
  const session = fakeSession({ events, nodes }, new Map())
  const handler = await deleteTurnRoute(new Map([['session-live', session]]))
  const answer = await callDeleteTurn(handler, { sessionId: 'session-live', turn: 1 })
  assert.ok(answer.status === 200 || answer.status === 500, `unexpected status ${answer.status}`)
  if (answer.status === 500) assert.equal(answer.body.error, 'host_dependency_unavailable')
  else assert.equal(answer.body.ok, true)
})
