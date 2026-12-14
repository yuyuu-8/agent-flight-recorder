import type { DatabaseSync } from 'node:sqlite';
import type {
  AgentFilter,
  AgentSummary,
  EventBody,
  EventKind,
  EventPage,
  EventRow,
  FileStat,
  ModelUsage,
  ProjectSummary,
  SearchHit,
  SessionDetail,
  SessionPage,
  SessionSort,
  SessionSummary,
  Step,
  ToolStat,
} from './api-types.ts';
import { toolResultText } from './normalize.ts';
import { readSpan } from './reader.ts';

const BODY_MAX = 400_000;

const SESSION_COLUMNS = `
  id, project_dir AS projectDir, cwd, git_branch AS gitBranch, cc_version AS ccVersion,
  coalesce(custom_title, ai_title, first_prompt, '(no prompt)') AS title,
  started_at AS startedAt, ended_at AS endedAt, event_count AS eventCount, prompt_count AS promptCount,
  tool_count AS toolCount, error_count AS errorCount, agent_count AS agentCount,
  input_tokens AS inputTokens, output_tokens AS outputTokens,
  cache_read_tokens AS cacheReadTokens, cache_creation_tokens AS cacheCreationTokens,
  cost_usd AS costUsd, cost_estimated AS costEstimated, lines_added AS linesAdded, lines_removed AS linesRemoved`;

const SORTS: Record<SessionSort, string> = {
  recent: 'ended_at DESC',
  cost: 'cost_usd DESC NULLS LAST',
  tokens: '(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) DESC',
  errors: 'error_count DESC',
  events: 'event_count DESC',
};

function clamp(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(Math.floor(value), max);
}

/** Turns free text into an FTS5 query: every word must match, the last one as a prefix. */
export function toFtsQuery(input: string): string | null {
  const words = input.split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return words.map((w, i) => `"${w.replaceAll('"', '""')}"${i === words.length - 1 ? '*' : ''}`).join(' ');
}

export function listProjects(db: DatabaseSync): ProjectSummary[] {
  return db
    .prepare(
      `SELECT project_dir AS projectDir, max(cwd) AS cwd, count(*) AS sessionCount,
              max(ended_at) AS lastActivity, sum(cost_usd) AS costUsd
       FROM sessions WHERE event_count > 0 GROUP BY project_dir ORDER BY lastActivity DESC`,
    )
    .all() as unknown as ProjectSummary[];
}

export interface ListSessionsOptions {
  project?: string;
  /** Substring match on the title, working directory or branch. */
  q?: string;
  sort?: SessionSort;
  limit?: number;
  offset?: number;
}

export function listSessions(db: DatabaseSync, opts: ListSessionsOptions = {}): SessionPage {
  const where = ['event_count > 0'];
  const params: (string | number)[] = [];
  if (opts.project) {
    where.push('project_dir = ?');
    params.push(opts.project);
  }
  if (opts.q?.trim()) {
    where.push(
      `(coalesce(custom_title, '') || ' ' || coalesce(ai_title, '') || ' ' || coalesce(first_prompt, '') || ' ' ||
        coalesce(cwd, '') || ' ' || coalesce(git_branch, '') || ' ' || id) LIKE ? ESCAPE '\\'`,
    );
    params.push(`%${opts.q.trim().replace(/[\\%_]/g, '\\$&')}%`);
  }
  const cond = where.join(' AND ');
  const order = SORTS[opts.sort ?? 'recent'] ?? SORTS.recent;

  const { total } = db.prepare(`SELECT count(*) AS total FROM sessions WHERE ${cond}`).get(...params) as { total: number };
  const items = db
    .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE ${cond} ORDER BY ${order}, id LIMIT ? OFFSET ?`)
    .all(...params, clamp(opts.limit, 100, 500), clamp(opts.offset, 0, Number.MAX_SAFE_INTEGER)) as unknown as SessionSummary[];
  return { total, items };
}

export function getSession(db: DatabaseSync, id: string): SessionDetail | null {
  const summary = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionSummary | undefined;
  if (!summary) return null;

  const agents = db
    .prepare(
      `SELECT f.agent_id AS agentId, a.agent_type AS agentType, a.description, a.tool_use_id AS toolUseId,
              (SELECT count(*) FROM events e WHERE e.file_id = f.id) AS eventCount
       FROM files f LEFT JOIN agents a ON a.session_id = f.session_id AND a.agent_id = f.agent_id
       WHERE f.session_id = ? AND f.agent_id IS NOT NULL
       ORDER BY (SELECT min(ts) FROM events e WHERE e.file_id = f.id)`,
    )
    .all(id) as unknown as AgentSummary[];

  const tools = db
    .prepare(
      `SELECT name, count(*) AS calls, sum(is_error) AS errors,
              coalesce(sum(ended_at - started_at), 0) AS totalMs
       FROM tool_calls WHERE session_id = ? GROUP BY name ORDER BY calls DESC`,
    )
    .all(id) as unknown as ToolStat[];

  const models = db
    .prepare(
      `SELECT model, count(*) AS messages, sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
              sum(cache_read_tokens) AS cacheReadTokens, sum(cache_creation_tokens) AS cacheCreationTokens
       FROM usage WHERE session_id = ? GROUP BY model ORDER BY outputTokens DESC`,
    )
    .all(id) as unknown as ModelUsage[];

  const files = db
    .prepare(
      `SELECT path, sum(op = 'read') AS reads, sum(op = 'edit') AS edits, sum(op = 'write') AS writes
       FROM file_ops WHERE session_id = ? GROUP BY path
       ORDER BY (edits + writes) DESC, reads DESC, path LIMIT 500`,
    )
    .all(id) as unknown as FileStat[];

  const { n } = db
    .prepare('SELECT count(*) AS n FROM events WHERE session_id = ? AND agent_id IS NULL')
    .get(id) as { n: number };

  return { ...summary, agents, tools, models, files, mainEventCount: n };
}

export interface ListEventsOptions {
  agent?: AgentFilter;
  /** Hide harness bookkeeping: attachments and meta records. */
  hideNoise?: boolean;
  limit?: number;
  offset?: number;
}

function eventFilter(sessionId: string, opts: ListEventsOptions): { cond: string; params: (string | number)[] } {
  const where = ['e.session_id = ?'];
  const params: (string | number)[] = [sessionId];
  const agent = opts.agent ?? 'main';
  if (agent === 'main') where.push('e.agent_id IS NULL');
  else if (agent !== 'all') {
    where.push('e.agent_id = ?');
    params.push(agent);
  }
  if (opts.hideNoise) where.push(`e.kind <> 'attachment' AND NOT (e.kind = 'system' AND e.subtype = 'turn_duration')`);
  return { cond: where.join(' AND '), params };
}

interface RawEventRow extends Omit<EventRow, 'isError' | 'flags' | 'resultError'> {
  isError: number;
  flags: string;
  resultError: number | null;
}

export function listEvents(
  db: DatabaseSync,
  sessionId: string,
  opts: ListEventsOptions = {},
): EventPage {
  const { cond, params } = eventFilter(sessionId, opts);
  const offset = clamp(opts.offset, 0, Number.MAX_SAFE_INTEGER);
  const { total } = db.prepare(`SELECT count(*) AS total FROM events e WHERE ${cond}`).get(...params) as { total: number };
  const rows = db
    .prepare(
      `SELECT e.id, e.agent_id AS agentId, e.ts, e.kind, e.subtype, e.tool_use_id AS toolUseId,
              e.tool_name AS toolName, e.is_error AS isError, e.flags, e.preview, e.text_len AS textLen,
              t.ended_at - t.started_at AS durationMs, t.is_error AS resultError,
              CASE e.kind WHEN 'tool_use' THEN t.result_event_id WHEN 'tool_result' THEN t.use_event_id END AS pairId
       FROM events e
       LEFT JOIN tool_calls t ON e.tool_use_id IS NOT NULL AND t.session_id = e.session_id AND t.tool_use_id = e.tool_use_id
       WHERE ${cond} ORDER BY e.ts, e.id LIMIT ? OFFSET ?`,
    )
    .all(...params, clamp(opts.limit, 200, 1000), offset) as unknown as RawEventRow[];

  const items = rows.map((r) => ({
    ...r,
    isError: r.isError === 1,
    resultError: r.resultError === 1,
    flags: r.flags ? r.flags.split(',') : [],
  }));
  return { total, offset, items };
}

/** Position of an event in the list that `listEvents` returns for the same options, or null. */
export function eventIndex(db: DatabaseSync, sessionId: string, eventId: number, opts: ListEventsOptions = {}): number | null {
  const target = db.prepare('SELECT ts FROM events WHERE id = ? AND session_id = ?').get(eventId, sessionId) as
    | { ts: number }
    | undefined;
  if (!target) return null;
  const { cond, params } = eventFilter(sessionId, opts);
  const { n } = db
    .prepare(`SELECT count(*) AS n FROM events e WHERE ${cond} AND (e.ts < ? OR (e.ts = ? AND e.id < ?))`)
    .get(...params, target.ts, target.ts, eventId) as { n: number };
  return n;
}

export function getSteps(db: DatabaseSync, sessionId: string): Step[] | null {
  const session = db.prepare('SELECT cwd FROM sessions WHERE id = ?').get(sessionId) as { cwd: string | null } | undefined;
  if (!session) return null;
  const rows = db
    .prepare(
      `SELECT use_event_id AS eventId, name, coalesce(target, '') AS target, is_error AS failed
       FROM tool_calls WHERE session_id = ? AND agent_id IS NULL ORDER BY started_at, use_event_id`,
    )
    .all(sessionId) as { eventId: number; name: string; target: string; failed: number }[];
  const prefix = session.cwd ? session.cwd + '/' : null;
  return rows.map((row) => ({
    eventId: row.eventId,
    name: row.name,
    target: prefix ? row.target.replaceAll(prefix, '') : row.target,
    failed: row.failed === 1,
  }));
}

export function search(db: DatabaseSync, query: string, limit?: number): SearchHit[] {
  const fts = toFtsQuery(query);
  if (!fts) return [];
  return db
    .prepare(
      `SELECT e.id AS eventId, e.session_id AS sessionId,
              coalesce(s.custom_title, s.ai_title, s.first_prompt, '(no prompt)') AS sessionTitle,
              s.project_dir AS projectDir, e.agent_id AS agentId, e.ts, e.kind, e.tool_name AS toolName,
              snippet(events_fts, 0, char(1), char(2), '…', 24) AS snippet
       FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
       WHERE events_fts MATCH ? ORDER BY e.ts DESC LIMIT ?`,
    )
    .all(fts, clamp(limit, 100, 500)) as unknown as SearchHit[];
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Replaces long base64 payloads so a raw record stays readable. */
function elide(value: unknown): unknown {
  if (typeof value === 'string') return value.length > 20_000 ? `${value.slice(0, 200)}… [${value.length} chars]` : value;
  if (Array.isArray(value)) return value.map(elide);
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, elide(v)]));
  return value;
}

/** Loads the full content of one event from the transcript file it was indexed from. */
export async function getEventBody(db: DatabaseSync, eventId: number): Promise<EventBody | null> {
  const row = db
    .prepare(
      `SELECT e.kind, e.block_index AS blockIndex, e.byte_offset AS byteOffset, e.byte_len AS byteLen, f.path
       FROM events e JOIN files f ON f.id = e.file_id WHERE e.id = ?`,
    )
    .get(eventId) as { kind: EventKind; blockIndex: number; byteOffset: number; byteLen: number; path: string } | undefined;
  if (!row) return null;

  let record: unknown;
  try {
    record = JSON.parse((await readSpan(row.path, row.byteOffset, row.byteLen)).toString('utf8'));
  } catch {
    return null; // the transcript changed or disappeared since indexing
  }
  if (!isObj(record)) return null;

  const message = isObj(record['message']) ? record['message'] : {};
  const content = message['content'];
  const block: unknown = Array.isArray(content) ? content[row.blockIndex] : undefined;

  let text: string;
  let format: EventBody['format'] = 'text';
  switch (row.kind) {
    case 'user_text':
      text = typeof content === 'string' ? content : isObj(block) ? String(block['text'] ?? '') : '';
      break;
    case 'assistant_text':
      text = isObj(block) ? String(block['text'] ?? '') : '';
      break;
    case 'thinking':
      text = isObj(block) ? String(block['thinking'] ?? '') : '';
      break;
    case 'tool_result':
      text = isObj(block) ? toolResultText(block['content']) : '';
      break;
    case 'tool_use':
      text = JSON.stringify(isObj(block) ? block['input'] : null, null, 2);
      format = 'json';
      break;
    case 'attachment': {
      const rendered = record['rendered'];
      const parts = Array.isArray(rendered)
        ? rendered.map((r) => (isObj(r) && typeof r['content'] === 'string' ? r['content'] : '')).filter(Boolean)
        : [];
      if (parts.length) text = parts.join('\n\n');
      else {
        text = JSON.stringify(elide(record['attachment']), null, 2);
        format = 'json';
      }
      break;
    }
    default:
      text = JSON.stringify(elide(isObj(block) ? block : record), null, 2);
      format = 'json';
  }

  const truncated = text.length > BODY_MAX;
  return { id: eventId, kind: row.kind, text: truncated ? text.slice(0, BODY_MAX) : text, format, truncated };
}
