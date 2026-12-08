import type { DatabaseSync } from 'node:sqlite';
import type { MarkKind, Timeline, TimelineLane, TimelineMark } from './api-types.ts';
import { REAL_PROMPT } from './indexer.ts';

const FLAG_MARKS: Record<string, MarkKind> = {
  interrupted: 'interrupt',
  denied: 'denied',
  compaction: 'compaction',
  api_error: 'api_error',
  refusal: 'refusal',
};

/**
 * Gives each subagent the first row that is free when it starts, so agents
 * running one after another share a row and parallel ones stack. Row 0 is the
 * main agent.
 */
export function packRows(spans: { startTs: number; endTs: number }[]): number[] {
  const rowEnds: number[] = [];
  return spans.map((span) => {
    let row = rowEnds.findIndex((end) => end < span.startTs);
    if (row === -1) row = rowEnds.length;
    rowEnds[row] = span.endTs;
    return row + 1;
  });
}

export function getTimeline(db: DatabaseSync, sessionId: string): Timeline | null {
  const session = db.prepare('SELECT started_at AS startTs, ended_at AS endTs FROM sessions WHERE id = ?').get(sessionId) as
    | { startTs: number | null; endTs: number | null }
    | undefined;
  if (!session) return null;

  const agents = db
    .prepare(
      `SELECT e.agent_id AS agentId, min(e.ts) AS startTs, max(e.ts) AS endTs,
              coalesce(a.description, a.agent_type, substr(e.agent_id, 1, 8)) AS label
       FROM events e LEFT JOIN agents a ON a.session_id = e.session_id AND a.agent_id = e.agent_id
       WHERE e.session_id = ? AND e.agent_id IS NOT NULL GROUP BY e.agent_id ORDER BY startTs, e.agent_id`,
    )
    .all(sessionId) as { agentId: string; startTs: number; endTs: number; label: string }[];

  const rows = packRows(agents);
  const lanes: TimelineLane[] = [
    { agentId: null, label: 'Main agent', row: 0, startTs: session.startTs ?? 0, endTs: session.endTs ?? 0 },
    ...agents.map((agent, i) => ({ ...agent, row: rows[i]! })),
  ];
  const laneOf = new Map<string | null, number>(lanes.map((lane, i) => [lane.agentId, i]));

  const toolIndex = new Map<string, number>();
  const calls = (
    db
      .prepare(
        `SELECT agent_id AS agentId, name, started_at AS startTs, coalesce(ended_at, started_at) AS endTs,
                is_error AS failed, use_event_id AS eventId
         FROM tool_calls WHERE session_id = ? ORDER BY started_at, use_event_id`,
      )
      .all(sessionId) as { agentId: string | null; name: string; startTs: number; endTs: number; failed: number; eventId: number }[]
  ).map((call) => {
    if (!toolIndex.has(call.name)) toolIndex.set(call.name, toolIndex.size);
    return {
      lane: laneOf.get(call.agentId) ?? 0,
      tool: toolIndex.get(call.name)!,
      startTs: call.startTs,
      endTs: Math.max(call.endTs, call.startTs),
      failed: call.failed === 1,
      eventId: call.eventId,
    };
  });

  const marks: TimelineMark[] = [];
  const flagged = db
    .prepare(
      `SELECT id AS eventId, agent_id AS agentId, ts, flags, (${REAL_PROMPT}) AS isPrompt
       FROM events WHERE session_id = ? AND (flags <> '' OR (${REAL_PROMPT})) ORDER BY ts, id`,
    )
    .all(sessionId) as { eventId: number; agentId: string | null; ts: number; flags: string; isPrompt: number }[];
  for (const row of flagged) {
    const lane = laneOf.get(row.agentId) ?? 0;
    if (row.isPrompt) marks.push({ kind: 'prompt', lane, ts: row.ts, eventId: row.eventId });
    for (const flag of row.flags.split(',')) {
      const kind = FLAG_MARKS[flag];
      if (kind) marks.push({ kind, lane, ts: row.ts, eventId: row.eventId });
    }
  }

  const context = db
    .prepare(
      `SELECT ts, input_tokens + cache_read_tokens + cache_creation_tokens AS tokens
       FROM usage WHERE session_id = ? AND agent_id IS NULL ORDER BY ts`,
    )
    .all(sessionId) as { ts: number; tokens: number }[];

  return { lanes, toolNames: [...toolIndex.keys()], calls, marks, context: context.map((c) => ({ ...c })) };
}
