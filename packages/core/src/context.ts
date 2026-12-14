import { closeSync, openSync, readSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { ContextBlob, ContextMessage, ContextSnapshot, ContextTool } from './api-types.ts';

/**
 * Rebuilds what the model was sent for one request.
 *
 * Claude Code logs every request as a delta against an earlier one: keep the
 * first `keep` messages of `base`, then append the `tail` hashes. A hash either
 * names a stored blob (a message that is not a transcript record, mostly
 * harness notes) or a transcript message. Transcript messages carry no hash, so
 * they are matched by position: the hashes a request appends line up with the
 * conversation turns written since the previous request. A hash with no turn
 * left to take stays unmatched instead of being guessed.
 */

interface RequestRow {
  id: string;
  ts: number;
  model: string | null;
  effort: string | null;
  max_tokens: number | null;
  thinking: string | null;
  query_source: string | null;
  shape_hash: string | null;
  base: string | null;
  keep: number;
  tail: string;
  byte_offset: number;
}

interface BlobRow {
  hash: string;
  kind: string;
  role: string | null;
  byte_offset: number;
  byte_len: number;
}

interface TurnEvent {
  id: number;
  kind: string;
  preview: string;
  byte_offset: number;
  text_len: number;
}

interface Turn {
  role: 'user' | 'assistant';
  eventId: number;
  preview: string;
  bytes: number;
}

const ASSISTANT_KINDS = new Set(['assistant_text', 'thinking', 'tool_use']);
const USER_KINDS = new Set(['user_text', 'tool_result', 'image']);
const HEAD_BYTES = 900;
const PREVIEW_MAX = 160;
const BLOB_TEXT_MAX = 200_000;

function readAt(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  const read = readSync(fd, buf, 0, length, offset);
  return read === length ? buf : buf.subarray(0, read);
}

/** Pulls the start of the first text out of the head of a blob line without parsing the whole line. */
export function previewFromHead(head: string): string {
  const match = /"(?:text|content|thinking)":"((?:[^"\\]|\\.)*)/.exec(head);
  if (!match?.[1]) return '';
  let raw = match[1].slice(0, PREVIEW_MAX * 2);
  // Drop a cut-off escape sequence at the end, then decode what is left.
  raw = raw.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, '');
  try {
    return (JSON.parse(`"${raw}"`) as string).replace(/\s+/g, ' ').trim().slice(0, PREVIEW_MAX);
  } catch {
    return '';
  }
}

/** Groups the conversation events written between two requests into the messages the API saw. */
function turnsBetween(events: TurnEvent[], from: number, to: number, cursor: { i: number }): Turn[] {
  const turns: Turn[] = [];
  while (cursor.i < events.length && events[cursor.i]!.byte_offset < to) {
    const ev = events[cursor.i++]!;
    if (ev.byte_offset < from) continue;
    const role = ASSISTANT_KINDS.has(ev.kind) ? 'assistant' : 'user';
    let turn = turns.at(-1);
    if (!turn || turn.role !== role) {
      turn = { role, eventId: ev.id, preview: ev.preview, bytes: 0 };
      turns.push(turn);
    }
    // The transcript line also holds data the model never saw, so count the text of the event instead.
    turn.bytes += ev.text_len;
  }
  return turns;
}

function describeShape(fd: number, row: BlobRow): { systemBytes: number; systemParts: number; tools: ContextTool[] } {
  const empty = { systemBytes: 0, systemParts: 0, tools: [] };
  let shape: unknown;
  try {
    shape = (JSON.parse(readAt(fd, row.byte_offset, row.byte_len).toString('utf8')) as { shape?: unknown }).shape;
  } catch {
    return empty;
  }
  if (!shape || typeof shape !== 'object') return empty;
  const { system, tools } = shape as { system?: unknown; tools?: unknown };
  const size = (v: unknown) => Buffer.byteLength(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''));
  const parts = typeof system === 'string' ? [system] : Array.isArray(system) ? system : [];
  return {
    systemParts: parts.length,
    systemBytes: parts.reduce((sum: number, part) => sum + size((part as { text?: unknown })?.text ?? part), 0),
    tools: (Array.isArray(tools) ? tools : []).map((tool) => ({
      name: String((tool as { name?: unknown })?.name ?? '?'),
      bytes: size(tool),
    })),
  };
}

/** The request that produced an assistant event, or the first request that carries any other event. */
export function getContextAt(db: DatabaseSync, eventId: number): ContextSnapshot | null {
  const event = db
    .prepare(
      `SELECT e.file_id, e.kind, e.byte_offset, e.agent_id, f.path
       FROM events e JOIN files f ON f.id = e.file_id WHERE e.id = ?`,
    )
    .get(eventId) as { file_id: number; kind: string; byte_offset: number; agent_id: string | null; path: string } | undefined;
  if (!event) return null;

  const requests = db
    .prepare('SELECT * FROM api_requests WHERE file_id = ? ORDER BY byte_offset')
    .all(event.file_id) as unknown as RequestRow[];
  if (requests.length === 0) return null;

  let target = -1;
  if (ASSISTANT_KINDS.has(event.kind)) {
    for (let i = 0; i < requests.length && requests[i]!.byte_offset < event.byte_offset; i++) target = i;
  } else {
    target = requests.findIndex((r) => r.byte_offset > event.byte_offset);
    if (target === -1) target = requests.length - 1;
  }
  if (target === -1) target = 0;

  const blobs = new Map<string, BlobRow>();
  for (const row of db.prepare('SELECT hash, kind, role, byte_offset, byte_len FROM api_blobs WHERE file_id = ?').all(event.file_id)) {
    blobs.set((row as unknown as BlobRow).hash, row as unknown as BlobRow);
  }
  const events = db
    .prepare(
      `SELECT id, kind, preview, byte_offset, text_len FROM events
       WHERE file_id = ? AND kind IN ('assistant_text', 'thinking', 'tool_use', 'user_text', 'tool_result', 'image')
       ORDER BY byte_offset, id`,
    )
    .all(event.file_id) as unknown as TurnEvent[];

  // Replay the deltas up to the target, matching transcript turns on the way.
  const lists = new Map<string, string[]>();
  const turnOf = new Map<string, Turn>();
  const cursor = { i: 0 };
  let prevOffset = 0;
  let list: string[] = [];
  let baseLength = 0;
  let fresh = new Set<string>();

  for (let i = 0; i <= target; i++) {
    const req = requests[i]!;
    const base = req.base ? (lists.get(req.base) ?? []) : [];
    const tail = JSON.parse(req.tail) as string[];
    baseLength = base.length;
    list = base.slice(0, req.keep).concat(tail);
    lists.set(req.id, list);

    // A turn is sent either as an unknown hash or as a blob of the same role; system blobs are harness notes.
    const turns = turnsBetween(events, prevOffset, req.byte_offset, cursor);
    let next = 0;
    for (const hash of tail) {
      if (turnOf.has(hash)) continue;
      const turn = turns[next];
      if (!turn) break;
      const blob = blobs.get(hash);
      if (!blob || blob.role === turn.role) {
        turnOf.set(hash, turn);
        next++;
      }
    }
    fresh = new Set(tail);
    prevOffset = req.byte_offset;
  }

  const req = requests[target]!;
  const fd = openSync(event.path, 'r');
  try {
    const messages: ContextMessage[] = list.map((hash, index) => {
      const blob = blobs.get(hash);
      const turn = turnOf.get(hash);
      if (blob) {
        const head = readAt(fd, blob.byte_offset, Math.min(blob.byte_len, HEAD_BYTES)).toString('utf8');
        const role = blob.role === 'user' || blob.role === 'assistant' || blob.role === 'system' ? blob.role : null;
        return {
          index,
          hash,
          role,
          source: 'blob',
          bytes: blob.byte_len,
          eventId: turn?.eventId ?? null,
          preview: previewFromHead(head) || (turn?.preview ?? ''),
          isNew: fresh.has(hash),
        };
      }
      if (turn) {
        return { index, hash, role: turn.role, source: 'transcript', bytes: turn.bytes, eventId: turn.eventId, preview: turn.preview, isNew: fresh.has(hash) };
      }
      return { index, hash, role: null, source: 'unknown', bytes: 0, eventId: null, preview: '', isNew: fresh.has(hash) };
    });

    const shapeRow = req.shape_hash ? blobs.get(req.shape_hash) : undefined;
    const shape = shapeRow ? describeShape(fd, shapeRow) : { systemBytes: 0, systemParts: 0, tools: [] };

    return {
      eventId,
      fileId: event.file_id,
      agentId: event.agent_id,
      requestId: req.id,
      requestIndex: target,
      requestCount: requests.length,
      ts: req.ts,
      model: req.model,
      effort: req.effort,
      maxTokens: req.max_tokens,
      thinking: req.thinking,
      querySource: req.query_source,
      systemBytes: shape.systemBytes,
      systemParts: shape.systemParts,
      tools: shape.tools,
      messages,
      dropped: Math.max(0, baseLength - req.keep),
    };
  } finally {
    closeSync(fd);
  }
}

/** Full text of one stored request message. */
export function getContextBlob(db: DatabaseSync, fileId: number, hash: string): ContextBlob | null {
  const row = db
    .prepare(
      `SELECT b.role, b.byte_offset, b.byte_len, f.path FROM api_blobs b JOIN files f ON f.id = b.file_id
       WHERE b.file_id = ? AND b.hash = ? AND b.kind = 'message'`,
    )
    .get(fileId, hash) as { role: string | null; byte_offset: number; byte_len: number; path: string } | undefined;
  if (!row) return null;

  let content: unknown;
  const fd = openSync(row.path, 'r');
  try {
    const record = JSON.parse(readAt(fd, row.byte_offset, row.byte_len).toString('utf8')) as { message?: { content?: unknown } };
    content = record.message?.content;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }

  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  const text = blocks
    .map((block) => {
      const b = block as { type?: string; text?: unknown; thinking?: unknown };
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      if (b.type === 'thinking' && typeof b.thinking === 'string') return b.thinking;
      return JSON.stringify(block, null, 2);
    })
    .join('\n\n');
  return { hash, role: row.role, text: text.slice(0, BLOB_TEXT_MAX), truncated: text.length > BLOB_TEXT_MAX };
}
