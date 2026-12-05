// dsh-next-session-kit — node half, assistant-reply edits.
//
// An edit NEVER rewrites the stored assistant event and never touches the
// transcript: it appends one ignorable `plugin:` bookkeeping record, and a
// message projection registered on `ctx.sessions` substitutes the edited text
// wherever the model-visible message is derived. That is the shipped mechanism
// for "change existing message content without changing the log"
// (`dsh-session` `src/surface.ts:34-47` `SessionMessageProjection`, reference
// implementation `dsh-compaction-image-offload` `src/projection.ts`).
//
// Verified in `src/surface.ts` `planSurfaceEvent` (lines 506-553): a projection
// is looked up by `event.type` for EVERY event, before the `surfaceOp` branch
// and independently of `MESSAGE_PROJECTION_EVENT_TYPES`. An unknown ignorable
// `plugin:` record passes `validateSurfaceMetadata` untouched (line 305-306:
// an unknown ignorable type returns before the surfaceOp checks) and therefore
// reaches `projections.find(...)` normally. Two consequences this module relies
// on:
//
//   * the projection IS invoked for our `plugin:` record, so an edit applies to
//     live sessions and to cold restores alike;
//   * `MESSAGE_PROJECTION_EVENT_TYPES` (`known-event-types.ts:89-91`, currently
//     only `image/offload`) does NOT list our type, so a host that does not
//     have this plugin loaded treats the record as inert and the log stays
//     readable — edits simply do not apply.
import {
  ASSISTANT_EDIT_RECORD_TYPE,
  MAX_EDIT_TEXT_LENGTH,
} from './turns.js'

export { ASSISTANT_EDIT_RECORD_TYPE }

/** Whether a runtime value is a JSON object rather than an array or scalar. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a runtime value is a non-negative safe event sequence. */
function isSeq(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/** Deep-freeze a small JSON value (message + its content blocks). */
function freeze(value) {
  if (Array.isArray(value)) {
    for (const item of value) freeze(item)
    return Object.freeze(value)
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) freeze(item)
    return Object.freeze(value)
  }
  return value
}

/**
 * Replace the TEXT of one message's content, keeping every non-text block in
 * its original position and order.
 *
 * Tool-call blocks must survive an edit: removing one would leave the matching
 * `tool/result` without its call, and the tool-pairing balance that compaction
 * cuts rely on (`dsh-compaction` `src/tool-pairing.ts`) would be broken for the
 * rest of the session. The edited text takes the position of the FIRST text
 * block (any further text blocks collapse into it), and is appended at the end
 * when the message had no text block at all.
 * @param {readonly object[]} content - the original content blocks.
 * @param {string} text - the replacement text.
 * @returns {object[]} a new content array; the input is not mutated.
 */
export function replaceAssistantText(content, text) {
  const blocks = Array.isArray(content) ? content : []
  const out = []
  let placed = false
  for (const block of blocks) {
    if (block?.type === 'text') {
      if (!placed) {
        out.push({ type: 'text', text })
        placed = true
      }
      continue
    }
    out.push(structuredClone(block))
  }
  if (!placed) out.push({ type: 'text', text })
  return out
}

/**
 * Decide whether one assistant message may be edited.
 * Pure: every refusal is a returned kind.
 * @param {{ seq: unknown, text: unknown, nodes: readonly number[], events: readonly object[] }} request
 *   the target seq, the requested text, `session.surface.nodes`, and the log.
 * @returns {{ kind: 'ok', seq: number, text: string }
 *   | { kind: 'invalid_seq' }
 *   | { kind: 'invalid_text' }
 *   | { kind: 'not_assistant_message' }} the decision.
 */
export function planAssistantEdit({ seq, text, nodes, events }) {
  if (!isSeq(seq)) return { kind: 'invalid_seq' }
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed.length === 0 || trimmed.length > MAX_EDIT_TEXT_LENGTH) return { kind: 'invalid_text' }
  // The target must be a CURRENT surface node holding an assistant message.
  // A shadowed seq (an edited turn later deleted, say) is not in `nodes`.
  if (!nodes.includes(seq)) return { kind: 'not_assistant_message' }
  const event = events[seq]
  if (event?.type !== 'assistant/message') return { kind: 'not_assistant_message' }
  if (event.data?.message?.role !== 'assistant') return { kind: 'not_assistant_message' }
  return { kind: 'ok', seq, text: trimmed }
}

/**
 * The pure message projection that makes a recorded edit model-visible.
 *
 * Contract of `SessionMessageProjection.project` (`src/surface.ts:34-47`):
 * validate the whole durable decision first, then return an immutable copy of
 * every changed CURRENT message keyed by its original seq. Message identity is
 * preserved and the input message is never mutated.
 *
 * A target that is no longer a current assistant node is NOT an error: a later
 * replacement may legally have shadowed it (delete-turn does exactly that), and
 * the transcript must stay readable. Records are applied in log order, so the
 * last record for one seq wins.
 */
export const assistantEditProjection = Object.freeze({
  type: ASSISTANT_EDIT_RECORD_TYPE,
  /**
   * @param {object} event - the committed `assistant-edit` record.
   * @param {{ nodes: readonly number[], events: readonly object[],
   *   baseSeq: number, messages: ReadonlyMap<number, object> }} context
   *   the history immediately before this record.
   * @returns {Map<number, object>} changed current messages by original seq.
   * @throws when the record payload is not the shape this plugin wrote.
   */
  project(event, context) {
    const data = event?.data
    if (!isRecord(data)) throw new Error(`${ASSISTANT_EDIT_RECORD_TYPE}: data must be an object`)
    if (!isSeq(data.seq)) throw new Error(`${ASSISTANT_EDIT_RECORD_TYPE}: data.seq must be a non-negative safe integer`)
    if (!Array.isArray(data.content)) throw new Error(`${ASSISTANT_EDIT_RECORD_TYPE}: data.content must be an array`)
    let text
    for (const block of data.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') text = block.text
    }
    if (typeof text !== 'string') {
      throw new Error(`${ASSISTANT_EDIT_RECORD_TYPE}: data.content must carry a text block`)
    }
    const messages = new Map()
    const seq = data.seq
    if (!context.nodes.includes(seq)) return messages
    const index = seq - context.baseSeq
    const source = index >= 0 ? context.events[index] : undefined
    if (source?.type !== 'assistant/message') return messages
    // Chain onto an earlier projection of the same node when one exists, so a
    // second edit composes with the first instead of resurrecting stale text.
    const base = context.messages.get(seq) ?? source.data?.message
    if (base?.role !== 'assistant') return messages
    messages.set(seq, freeze({
      ...base,
      content: replaceAssistantText(base.content, text),
    }))
    return messages
  },
})

/**
 * Append one assistant-edit decision to a live session's log.
 * @param {object} session - the live `Session`.
 * @param {number} seq - the assistant message's surface seq.
 * @param {string} text - the replacement text (already validated).
 * @param {{ appendRecord: (session: object, type: string, data: object) => void,
 *   now?: (() => number)|undefined }} deps - the host seam.
 * @returns {{ ok: true, seq: number }} the committed decision.
 */
export function editAssistantMessage(session, seq, text, deps) {
  const now = deps.now ?? Date.now
  deps.appendRecord(session, ASSISTANT_EDIT_RECORD_TYPE, {
    seq,
    content: [{ type: 'text', text }],
    time: now(),
  })
  return { ok: true, seq }
}
