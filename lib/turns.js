// dsh-next-session-kit — node half, turn/record core (pure).
//
// Everything here is a decision over plain data (a surface node list and the
// session event log), plus ONE function that commits the appends
// ({@link deleteTurn}). Nothing imports a DSH package, so `node --test` can
// drive it with plain objects; the host wiring lives in `lib/index.js`.
//
// The two operations both APPEND to the live log through the official seams
// and never rewrite it:
//
//   delete-turn   `compaction/prune` (log-only shadow price) followed
//                 synchronously by a surface `replace` user/message
//                 (dsh-compaction-basic `src/region.ts` commitCompactionBody;
//                 dsh-compaction-tool-result-pruner `src/index.ts` pruneSession).
//   records       the durable bookkeeping records the plugin appends for itself
//                 with `appendPluginRecord` (dsh-session `src/index.ts:498-504`).
//
// Vocabulary mirrored from the shipped sources rather than guessed:
//
//   * A surface node is a bare `SessionSeq` number, not an object: `node.seq`
//     does not exist (`dsh-session` `src/surface.ts:246-252` — `nodes:
//     readonly SessionSeq[]`). The event behind it is `events[seq]`.
//   * A node's turn is `event.data.turn` when the event carries one
//     (`turn/*`, `step/*`, `system/message`, `developer/message`,
//     `assistant/message`, `tool/result` — `src/types.ts:287-393`). A
//     `user/message` payload is a bare `UserMessage` with NO turn field, so its
//     turn is the number of the `turn/start` that is in force at its seq.
//   * "Shadowed" is not a flag on a node: a replacement splices the shadowed
//     seqs OUT of `surface.nodes` (`src/surface.ts:414-433,573-578`), so a
//     deleted turn is recognized by its events still being in the log while
//     none of them is a current surface node any more.
//   * `start`/`end` are surface POSITIONS, never numeric order: a prior replace
//     can land a high seq at an older position, so `start` may exceed `end`
//     (`dsh-compaction` `src/types.ts:107-115`). Both are resolved with
//     `indexOf` over `surface.nodes`.
import { randomUUID } from 'node:crypto'

/** Record type of one "turn removed from the model context" decision. */
export const TURN_DELETE_RECORD_TYPE = 'plugin:dsh-next-session-kit/turn-delete'

/** Record type of one "assistant reply edited" decision. */
export const ASSISTANT_EDIT_RECORD_TYPE = 'plugin:dsh-next-session-kit/assistant-edit'

/**
 * Model-facing text of the replacement user/message that closes a deleted turn.
 *
 * The replacement must project to a message a provider will accept. An EMPTY
 * text block is NOT safe: `validateSessionEventData` would allow it
 * (`src/surface.ts:166-220` only checks roles/tool blocks) and the DeepSeek
 * wire serializer drops an all-empty user message (`dsh-llm-deepseek`
 * `src/serialize.ts:66,123`), but the pi-ai adapter pushes it through as
 * `{ role: 'user', content: '' }` (`dsh-llm-pi-ai` `src/context.ts:270`), which
 * providers reject. So this uses the same convention the shipped tool-result
 * pruner uses for removed spans — a bracketed marker
 * (`dsh-compaction-tool-result-pruner` `src/config.ts:7` `PRUNE_MARKER`) —
 * which the model reads and the human transcript never shows, because a
 * replacement node is model-only (`src/surface.ts:79-93`: the transcript is
 * built from append-origin events).
 */
export const TURN_DELETE_MARKER = '\n\n[... conversation turn removed from model context ...]\n\n'

/** Longest accepted edited reply, in characters after trimming. */
export const MAX_EDIT_TEXT_LENGTH = 20000

/** Event types that may own a surface node (`src/surface.ts:50-56`). */
const SURFACE_EVENT_TYPES = Object.freeze(new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]))

/** Whether a runtime value is a non-negative safe event sequence. */
function isSeq(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/** Whether a runtime value is a JSON object rather than an array or scalar. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether one event is a compaction checkpoint replacement — the model-only
 * user message a compaction (or this plugin's turn delete) lands in place of a
 * shadowed range (`dsh-compaction` `src/checkpoint.ts` `compactCheckpointSource`).
 * Such a node is a REPLACEMENT, not content of the turn it sits after, so it is
 * never treated as a member of any turn (otherwise a second delete of the same
 * turn would find and shadow the previous checkpoint).
 * @param {unknown} event - a session event.
 * @returns {boolean} true for a `compact-checkpoint` user message.
 */
export function isCompactionCheckpoint(event) {
  return event?.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
}

/**
 * Resolve the turn number in force at every log position.
 *
 * `data.turn` wins when present; otherwise the number of the most recent
 * `turn/start` carries over, which is what gives a `user/message` prompt (a bare
 * `UserMessage` with no turn field) the turn it opened. Positions before the
 * first `turn/start` report turn 0.
 * @param {readonly object[]} events - the contiguous session log.
 * @returns {number[]} one turn number per seq.
 */
export function turnSequence(events) {
  const turns = new Array(events.length)
  let current = 0
  for (let seq = 0; seq < events.length; seq += 1) {
    const own = events[seq]?.data?.turn
    if (isSeq(own)) current = own
    turns[seq] = current
  }
  return turns
}

/**
 * The turn one surface node belongs to, or null when the node is not turn
 * content at all (a compaction checkpoint replacement, or an out-of-range seq).
 * @param {readonly object[]} events - the session log.
 * @param {number[]} turns - {@link turnSequence} of the same log.
 * @param {number} seq - the surface node.
 * @returns {number|null} the turn, or null.
 */
export function surfaceNodeTurn(events, turns, seq) {
  if (!isSeq(seq) || seq >= events.length) return null
  if (isCompactionCheckpoint(events[seq])) return null
  return turns[seq] ?? null
}

/**
 * Locate one turn on the current surface and decide whether it may be deleted.
 * Pure: every refusal is a returned kind, never a throw.
 * @param {{ turn: number, nodes: readonly number[], events: readonly object[] }} request
 *   the requested turn, the current `session.surface.nodes` in surface order,
 *   and the session log.
 * @returns {{ kind: 'ok', turn: number, start: number, end: number, startIndex: number,
 *   endIndex: number, shadowedSeqs: number[] }
 *   | { kind: 'invalid_turn' }
 *   | { kind: 'turn_not_found' }
 *   | { kind: 'already_deleted' }
 *   | { kind: 'system_head' }} the plan or the refusal.
 */
export function planTurnDelete({ turn, nodes, events }) {
  if (!isSeq(turn)) return { kind: 'invalid_turn' }
  const turns = turnSequence(events)
  const current = []
  for (const seq of nodes) {
    if (surfaceNodeTurn(events, turns, seq) === turn) current.push(seq)
  }
  if (current.length === 0) {
    // A turn whose events are in the log but no longer on the surface was
    // already replaced: "shadowed" is exactly absence from `surface.nodes`.
    const everPlaced = events.some(event => SURFACE_EVENT_TYPES.has(event?.type)
      && isSeq(event.seq)
      && surfaceNodeTurn(events, turns, event.seq) === turn)
    return { kind: everPlaced ? 'already_deleted' : 'turn_not_found' }
  }
  const startIndex = nodes.indexOf(current[0])
  const endIndex = nodes.indexOf(current[current.length - 1])
  // `current` is a subsequence of `nodes`, so both indexes exist; the guard is
  // for a caller that hands over inconsistent inputs.
  if (startIndex === -1 || endIndex === -1 || startIndex > endIndex) return { kind: 'turn_not_found' }
  const shadowedSeqs = nodes.slice(startIndex, endIndex + 1)
  // A replacement covering surface node 0 while that node is the system prompt
  // is refused by the fold itself (`src/surface.ts:491-504`).
  if (startIndex === 0 && events[nodes[0]]?.type === 'system/message') return { kind: 'system_head' }
  return {
    kind: 'ok',
    turn,
    start: current[0],
    end: current[current.length - 1],
    startIndex,
    endIndex,
    shadowedSeqs,
  }
}

/**
 * Tool-pairing balance of every cut of one surface.
 *
 * Faithful re-implementation of `toolPairingBalancedBefore` /
 * `toolPairingBalancedAfter` (`dsh-compaction` `src/tool-pairing.ts`): an
 * assistant message opens one in-progress call per `tool-call` block, a
 * `tool/result` closes one, and a cut is balanced when none is open across it.
 * It is re-implemented rather than imported because a profile plugin can only
 * load a SECOND module instance of `@deepseek-ai/dsh-compaction` (bare imports
 * do not resolve beside a desktop profile; `lib/hostdeps.js` documents the same
 * constraint), and keeping the check here makes the decision unit-testable.
 * @param {{ nodes: readonly number[], events: readonly object[] }} request
 *   the current surface and the log behind it.
 * @returns {boolean[]|null} `n + 1` cut balances (`cut[i]` is the cut before
 *   node `i`, the last entry the cut after the tail), or null when the inputs
 *   do not agree (missing event, result without a call).
 */
export function toolPairingCuts({ nodes, events }) {
  const cuts = [true]
  let open = 0
  for (const seq of nodes) {
    const event = events[seq]
    if (event === undefined || event === null) return null
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) return null
      for (const block of content) {
        if (block?.type === 'tool-call') open += 1
      }
    } else if (event.type === 'tool/result') {
      open -= 1
      // A result with no preceding open call is a corrupt surface, which the
      // shipped helper also treats as an error rather than "balanced".
      if (open < 0) return null
    }
    cuts.push(open === 0)
  }
  return cuts
}

/**
 * Whether the cut immediately before one surface node is balanced.
 * @param {readonly number[]} nodes - the current surface.
 * @param {boolean[]|null} cuts - {@link toolPairingCuts} of that surface.
 * @param {number} seq - a current surface node.
 * @returns {boolean} false when the seq is absent or the folds disagree.
 */
export function balancedBefore(nodes, cuts, seq) {
  if (cuts === null) return false
  const index = nodes.indexOf(seq)
  return index === -1 ? false : cuts[index] === true
}

/**
 * Whether the cut immediately after one surface node is balanced.
 * @param {readonly number[]} nodes - the current surface.
 * @param {boolean[]|null} cuts - {@link toolPairingCuts} of that surface.
 * @param {number} seq - a current surface node.
 * @returns {boolean} false when the seq is absent or the folds disagree.
 */
export function balancedAfter(nodes, cuts, seq) {
  if (cuts === null) return false
  const index = nodes.indexOf(seq)
  return index === -1 ? false : cuts[index + 1] === true
}

/**
 * Build the replacement user message that closes a deleted turn.
 *
 * The source kind is `compact-checkpoint` — the producer-owned kind compaction
 * already uses for exactly this event shape (`dsh-compaction`
 * `src/checkpoint.ts`). A `plugin` kind is forbidden by the V4 message-source
 * admission rule (`dsh-session-format-v3-to-v4` `src/message-sources.ts:9`),
 * which is why the kind and a `compactionId` are reused instead of inventing a
 * source of our own.
 * @param {{ id: string, text: string, compactionId: string }} input - message
 *   identity, model-facing text, and the synthetic compaction identity.
 * @returns {object} the frozen user message.
 */
export function checkpointMessage({ id, text, compactionId }) {
  return Object.freeze({
    id,
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'compact-checkpoint', compactionId }),
  })
}

/**
 * Heuristic price of the shadowed range for the `compaction/prune` shadow
 * price: the sum of the token meter's `estimateMessage` over the derived
 * messages of those nodes, which is exactly what the shipped pruner declares
 * (`dsh-compaction-tool-result-pruner` `src/index.ts:160-164`). The token meter
 * folds this claim into its running surface total
 * (`dsh-token-meter` `src/surface-projection.ts:64-95`) and throws if the
 * immediately following replacement names a different range.
 * @param {{ shadowedSeqs: readonly number[], events: readonly object[],
 *   deriveMessage: (event: object) => object|null,
 *   estimateMessage?: ((message: object) => number)|undefined }} request
 *   the shadowed nodes, the log, the surface derivation, and the meter.
 * @returns {number} the declared token count (0 without a meter).
 */
export function shadowedTokenCount({ shadowedSeqs, events, deriveMessage, estimateMessage }) {
  if (typeof estimateMessage !== 'function') return 0
  let total = 0
  for (const seq of shadowedSeqs) {
    const event = events[seq]
    if (event === undefined) continue
    const message = deriveMessage(event)
    if (message === null || message === undefined) continue
    const tokens = estimateMessage(message)
    if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) total += tokens
  }
  return total
}

/**
 * Delete one turn from the MODEL context of a live session.
 *
 * The append sequence is contractual and cannot be rearranged:
 *   1. `compaction/prune` — log-only shadow price of the exact range;
 *   2. `user/message` with a `replace` over that range — the token meter's fold
 *      consumes the immediately preceding claim, so these two must be adjacent;
 *   3. the plugin's own `turn-delete` record, so the log itself says what was
 *      removed and a client needs no out-of-band state.
 * No `compaction/start`/`compaction/end` bracket is appended: validation does
 * not require one for a model-free replacement, and the tool-result pruner does
 * not append one either.
 * @param {object} session - the live `Session`.
 * @param {number} turn - the turn to remove.
 * @param {{ appendRecord: (session: object, type: string, data: object) => void,
 *   balancedBefore: (nodes: readonly number[], cuts: boolean[]|null, seq: number) => boolean,
 *   balancedAfter: (nodes: readonly number[], cuts: boolean[]|null, seq: number) => boolean,
 *   estimateMessage?: ((message: object) => number)|undefined,
 *   now?: (() => number)|undefined,
 *   newId?: (() => string)|undefined }} deps
 *   the host seams; `now`/`newId` default to the real clock and UUIDs.
 * @returns {{ ok: true, turn: number, shadowedSeqs: number[] }
 *   | { kind: 'invalid_turn'|'turn_not_found'|'already_deleted'|'system_head'|'unbalanced' }}
 *   the committed result or the refusal.
 */
export function deleteTurn(session, turn, deps) {
  const events = session.snapshotEvents()
  const nodes = [...session.surface.nodes]
  const plan = planTurnDelete({ turn, nodes, events })
  if (plan.kind !== 'ok') return plan
  const cuts = toolPairingCuts({ nodes, events })
  if (!deps.balancedBefore(nodes, cuts, plan.start) || !deps.balancedAfter(nodes, cuts, plan.end)) {
    return { kind: 'unbalanced' }
  }
  const tokens = shadowedTokenCount({
    shadowedSeqs: plan.shadowedSeqs,
    events,
    deriveMessage: event => session.deriveEventMessage(event),
    estimateMessage: deps.estimateMessage,
  })
  const prune = session.append('compaction/prune', {
    shadowedRange: { start: plan.start, end: plan.end },
    shadowedSeqs: plan.shadowedSeqs,
    shadowedTokenCount: tokens,
  })
  const now = deps.now ?? Date.now
  const newId = deps.newId ?? randomUUID
  const message = checkpointMessage({
    id: newId(),
    text: TURN_DELETE_MARKER,
    compactionId: newId(),
  })
  session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: plan.start, endSeq: plan.end },
    sourceEventSeqs: [prune.seq, ...plan.shadowedSeqs],
  })
  // The bookkeeping record is how a client shows the "Deleted" badge and how a
  // repeat delete reports already_deleted. The removal itself does not need
  // it — the surface replacement already took the turn off the model path —
  // so a host whose own session module cannot be loaded (a second module
  // instance would reject the private-member call) must not lose the removal
  // for the sake of a badge.
  let recorded = true
  try {
    deps.appendRecord(session, TURN_DELETE_RECORD_TYPE, {
      turn: plan.turn,
      shadowedSeqs: plan.shadowedSeqs,
      time: now(),
    })
  } catch {
    recorded = false
  }
  return { ok: true, turn: plan.turn, shadowedSeqs: plan.shadowedSeqs, recorded }
}

/**
 * The single text string carried by a recorded `content` array.
 * @param {unknown} content - the record's `content` field.
 * @returns {string|null} the text, or null when the shape is not ours.
 */
export function recordedText(content) {
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') return block.text
  }
  return null
}

/** One bookkeeping record read back out of a log, or undefined for any other event. */
function recordOf(event) {
  if (event?.ignorable !== true) return undefined
  if (event.type !== TURN_DELETE_RECORD_TYPE && event.type !== ASSISTANT_EDIT_RECORD_TYPE) return undefined
  return isRecord(event.data) ? event.data : undefined
}

/**
 * Group this plugin's durable records out of one session log for the client.
 *
 * `edits` is the LAST record per target (an edit record is a patch, so the
 * newest one wins); `editHistory` is every record in log order, which is the
 * only complete history an append-only design can offer; `deletedTurns` is
 * every turn-delete record.
 * @param {readonly object[]} events - the session log, contiguous from seq 0.
 * @returns {{ edits: Array<{ seq: number, turn: number|null, time: number, text: string }>,
 *   editHistory: Array<{ seq: number, time: number, text: string }>,
 *   deletedTurns: Array<{ turn: number, shadowedSeqs: number[], time: number }> }}
 *   the client view.
 */
export function readRecords(events) {
  const turns = turnSequence(events)
  const editHistory = []
  const deletedTurns = []
  const latest = new Map()
  for (const event of events) {
    const data = recordOf(event)
    if (data === undefined) continue
    const time = typeof data.time === 'number' && Number.isFinite(data.time) ? data.time : event.time
    if (event.type === ASSISTANT_EDIT_RECORD_TYPE) {
      const text = recordedText(data.content)
      if (!isSeq(data.seq) || text === null) continue
      const entry = { seq: data.seq, time, text }
      editHistory.push(entry)
      // Map.set keeps the FIRST insertion position but the LAST value, which is
      // exactly "newest record per target".
      latest.set(entry.seq, entry)
    } else if (isSeq(data.turn)) {
      deletedTurns.push({
        turn: data.turn,
        shadowedSeqs: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.filter(isSeq) : [],
        time,
      })
    }
  }
  const edits = [...latest.values()]
    .sort((left, right) => left.seq - right.seq)
    .map(entry => ({
      seq: entry.seq,
      turn: isSeq(events[entry.seq]?.data?.turn) ? events[entry.seq].data.turn : turns[entry.seq] ?? null,
      time: entry.time,
      text: entry.text,
    }))
  return { edits, editHistory, deletedTurns }
}
