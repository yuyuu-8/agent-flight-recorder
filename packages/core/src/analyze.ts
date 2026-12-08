import type { DatabaseSync } from 'node:sqlite';
import type { Analysis, Finding } from './api-types.ts';
import { REAL_PROMPT } from './indexer.ts';

export interface AnalysisCall {
  eventId: number;
  agentId: string | null;
  name: string;
  target: string | null;
  /** The tool input as JSON text; may be cut off for very large inputs. */
  input: string;
  ts: number;
  failed: boolean;
  /** Why the call was denied, when it was. */
  denied: string | null;
  /** For file tools: the path and what was done to it. */
  path: string | null;
  op: 'read' | 'edit' | 'write' | null;
}

export interface AnalysisMoment {
  kind: 'prompt' | 'interrupt' | 'compaction';
  eventId: number;
  ts: number;
  text: string;
}

export interface AnalysisInput {
  /** In time order. */
  calls: AnalysisCall[];
  /** Main-agent prompts, interrupts and compactions, in time order. */
  moments: AnalysisMoment[];
}

/** How many recent calls of one agent count as "the same stretch of work". */
const REPEAT_WINDOW = 15;
const REPEAT_MIN = 3;
const STREAK_MIN = 3;
const THRASH_MIN = 10;
const REREAD_MIN = 3;
const CORRECTION_MIN_WORDS = 3;
const HOTSPOT_WINDOW = 40;
const HOTSPOT_MIN_WEIGHT = 5;

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function byAgent(calls: AnalysisCall[]): Map<string | null, AnalysisCall[]> {
  const groups = new Map<string | null, AnalysisCall[]>();
  for (const call of calls) {
    const list = groups.get(call.agentId);
    if (list) list.push(call);
    else groups.set(call.agentId, [call]);
  }
  return groups;
}

function finding(call: { eventId: number; agentId: string | null; ts: number }, rest: Omit<Finding, 'eventId' | 'agentId' | 'ts'>): Finding {
  return { eventId: call.eventId, agentId: call.agentId, ts: call.ts, ...rest };
}

/** Tools that look at outside state, where asking again with the same input is normal use. */
function isObservation(call: AnalysisCall): boolean {
  return call.name.startsWith('mcp__') || call.name === 'BashOutput' || call.name === 'TaskOutput';
}

/**
 * The same call with the same input, made again and again within a short
 * stretch with no file change in between. Rerunning a build or a test after an
 * edit is ordinary work and does not count.
 */
function findRepeats(calls: AnalysisCall[]): Finding[] {
  const out: Finding[] = [];
  for (const list of byAgent(calls).values()) {
    const runs = new Map<string, { first: AnalysisCall; count: number; lastIndex: number; epoch: number }>();
    /** Counts file changes by this agent; a repeat only continues while it stays the same. */
    let epoch = 0;
    const flush = (run: { first: AnalysisCall; count: number }) => {
      if (run.count < REPEAT_MIN) return;
      out.push(
        finding(run.first, {
          kind: 'repeat',
          severity: run.count >= 5 ? 3 : 2,
          title: `${run.first.name} repeated ${run.count} times with the same input and no file change in between`,
          detail: run.first.target ?? '',
        }),
      );
    };
    list.forEach((call, index) => {
      if ((call.op === 'edit' || call.op === 'write') && !call.failed) epoch++;
      if (isObservation(call) && !call.failed) return;
      const key = `${call.name}\u0000${call.input}`;
      const run = runs.get(key);
      if (run && index - run.lastIndex <= REPEAT_WINDOW && run.epoch === epoch) {
        run.count++;
        run.lastIndex = index;
      } else {
        if (run) flush(run);
        runs.set(key, { first: call, count: 1, lastIndex: index, epoch });
      }
    });
    for (const run of runs.values()) flush(run);
  }
  return out;
}

/** Several failed calls in a row by one agent. Denials are the user's doing and are reported separately. */
function findErrorStreaks(calls: AnalysisCall[]): Finding[] {
  const out: Finding[] = [];
  for (const list of byAgent(calls).values()) {
    let streak: AnalysisCall[] = [];
    const flush = () => {
      const first = streak[0];
      if (first && streak.length >= STREAK_MIN) {
        const tools = [...new Set(streak.map((c) => c.name))].join(', ');
        out.push(
          finding(first, {
            kind: 'error_streak',
            severity: streak.length >= 5 ? 3 : 2,
            title: `${streak.length} tool calls failed in a row`,
            detail: tools,
          }),
        );
      }
      streak = [];
    };
    for (const call of list) {
      if (call.failed && !call.denied) streak.push(call);
      else flush();
    }
    flush();
  }
  return out;
}

const DENIAL_TEXT: Record<string, string> = {
  'user-rejected': 'The user rejected',
  'permission-rule': 'A permission rule blocked',
  'automode-blocked': 'Auto mode blocked',
  'automode-unavailable': 'Auto mode could not approve',
  interrupted: 'The user interrupted',
};

function findDenials(calls: AnalysisCall[]): Finding[] {
  return calls
    .filter((call) => call.denied)
    .map((call) =>
      finding(call, {
        kind: 'denied',
        severity: call.denied === 'user-rejected' ? 2 : 1,
        title: `${DENIAL_TEXT[call.denied!] ?? 'Denied:'} ${call.name}`,
        detail: call.target ?? '',
      }),
    );
}

function editPair(input: string): { before: string; after: string } | null {
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    const before = parsed['old_string'];
    const after = parsed['new_string'];
    return typeof before === 'string' && typeof after === 'string' && before !== after ? { before, after } : null;
  } catch {
    return null; // input was cut off
  }
}

/** An edit that puts back exactly what an earlier edit of the same file replaced. */
function findReverts(calls: AnalysisCall[]): Finding[] {
  const applied = new Map<string, Set<string>>();
  const out: Finding[] = [];
  for (const call of calls) {
    if (call.name !== 'Edit' || !call.path || call.failed) continue;
    const pair = editPair(call.input);
    if (!pair) continue;
    const done = applied.get(call.path) ?? new Set<string>();
    if (done.has(`${pair.after}\u0000${pair.before}`)) {
      out.push(
        finding(call, {
          kind: 'revert',
          severity: 1,
          title: `Undid an earlier change to ${basename(call.path)}`,
          detail: call.path,
        }),
      );
    }
    done.add(`${pair.before}\u0000${pair.after}`);
    applied.set(call.path, done);
  }
  return out;
}

/** Many edits to one file inside a single turn, with no new instruction in between. */
function findThrash(input: AnalysisInput): Finding[] {
  const prompts = input.moments.filter((m) => m.kind === 'prompt').map((m) => m.ts);
  let turn = 0;
  const counts = new Map<string, { first: AnalysisCall; count: number }>();
  const out: Finding[] = [];
  const flush = () => {
    for (const { first, count } of counts.values()) {
      if (count < THRASH_MIN) continue;
      out.push(
        finding(first, {
          kind: 'thrash',
          severity: count >= THRASH_MIN * 2 ? 2 : 1,
          title: `${basename(first.path!)} edited ${count} times in one turn`,
          detail: first.path!,
        }),
      );
    }
    counts.clear();
  };
  for (const call of input.calls) {
    while (turn < prompts.length && prompts[turn]! <= call.ts) {
      flush();
      turn++;
    }
    if (call.op !== 'edit' || !call.path || call.failed) continue;
    const key = `${call.agentId}\u0000${call.path}`;
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { first: call, count: 1 });
  }
  flush();
  return out;
}

/** Files the main agent reads again after a compaction: context it had and lost. */
function findRereads(input: AnalysisInput): Finding[] {
  const compactions = input.moments.filter((m) => m.kind === 'compaction');
  const out: Finding[] = [];
  compactions.forEach((compaction, i) => {
    const until = compactions[i + 1]?.ts ?? Infinity;
    const before = new Set<string>();
    const again = new Set<string>();
    for (const call of input.calls) {
      if (call.agentId !== null || call.op !== 'read' || !call.path) continue;
      if (call.ts < compaction.ts) before.add(call.path);
      else if (call.ts < until && before.has(call.path)) again.add(call.path);
    }
    if (again.size < REREAD_MIN) return;
    out.push({
      kind: 'reread',
      severity: again.size >= 8 ? 2 : 1,
      eventId: compaction.eventId,
      agentId: null,
      ts: compaction.ts,
      title: `Reread ${plural(again.size, 'file')} after a compaction`,
      detail: [...again].slice(0, 4).map(basename).join(', ') + (again.size > 4 ? '…' : ''),
    });
  });
  return out;
}

/** A prompt that follows an interrupt or a rejection, before the agent did anything else. */
function findCorrections(input: AnalysisInput): { findings: Finding[]; corrections: Analysis['corrections'] } {
  const stops = [
    ...input.moments.filter((m) => m.kind === 'interrupt').map((m) => m.ts),
    ...input.calls.filter((c) => c.denied === 'user-rejected').map((c) => c.ts),
  ].sort((a, b) => a - b);
  const prompts = input.moments.filter((m) => m.kind === 'prompt');
  const findings: Finding[] = [];
  const corrections: Analysis['corrections'] = [];
  const used = new Set<number>();

  for (const stop of stops) {
    const prompt = prompts.find((p) => p.ts >= stop);
    if (!prompt || used.has(prompt.eventId)) continue;
    // "continue" or "go on" after a stop resumes the work; it does not redirect it.
    if (prompt.text.trim().split(/\s+/).length < CORRECTION_MIN_WORDS) continue;
    // Work that started between the stop and the prompt means the prompt answers something else.
    if (input.calls.some((c) => c.agentId === null && !c.denied && c.ts > stop && c.ts < prompt.ts)) continue;
    used.add(prompt.eventId);
    corrections.push({ eventId: prompt.eventId, ts: prompt.ts, text: prompt.text });
    findings.push({
      kind: 'correction',
      severity: 3,
      eventId: prompt.eventId,
      agentId: null,
      ts: prompt.ts,
      title: 'The user stopped the agent and redirected it',
      detail: prompt.text,
    });
  }
  return { findings, corrections };
}

/** The window of consecutive tool calls that holds the most signal weight. */
function findHotspot(calls: AnalysisCall[], findings: Finding[]): Analysis['hotspot'] {
  if (findings.length === 0 || calls.length === 0) return null;
  // Position of each finding on the call sequence.
  const position = (ts: number) => {
    let lo = 0;
    let hi = calls.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (calls[mid]!.ts < ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const placed = findings.map((f) => ({ f, at: position(f.ts) })).sort((a, b) => a.at - b.at || a.f.ts - b.f.ts);

  let best: { weight: number; first: Finding; signals: number } | null = null;
  let start = 0;
  let weight = 0;
  placed.forEach((item, end) => {
    weight += item.f.severity;
    while (item.at - placed[start]!.at > HOTSPOT_WINDOW) weight -= placed[start++]!.f.severity;
    if (!best || weight > best.weight) best = { weight, first: placed[start]!.f, signals: end - start + 1 };
  });

  const found = best as { weight: number; first: Finding; signals: number } | null;
  if (!found || found.weight < HOTSPOT_MIN_WEIGHT || found.signals < 2) return null;
  const { first } = found;
  return { eventId: first.eventId, agentId: first.agentId, ts: first.ts, signals: found.signals, calls: HOTSPOT_WINDOW };
}

export function analyze(input: AnalysisInput): Analysis {
  const { findings: correctionFindings, corrections } = findCorrections(input);
  const findings = [
    ...findRepeats(input.calls),
    ...findErrorStreaks(input.calls),
    ...findDenials(input.calls),
    ...findReverts(input.calls),
    ...findThrash(input),
    ...findRereads(input),
    ...correctionFindings,
  ].sort((a, b) => a.ts - b.ts || a.eventId - b.eventId);
  return { findings, hotspot: findHotspot(input.calls, findings), corrections };
}

export function getAnalysis(db: DatabaseSync, sessionId: string): Analysis | null {
  if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) return null;

  const calls = (
    db
      .prepare(
        `SELECT t.use_event_id AS eventId, t.agent_id AS agentId, t.name, t.target, e.text AS input,
                t.started_at AS ts, t.is_error AS failed, t.denied, f.path, f.op
         FROM tool_calls t
         JOIN events e ON e.id = t.use_event_id
         LEFT JOIN file_ops f ON f.session_id = t.session_id AND f.tool_use_id = t.tool_use_id
         WHERE t.session_id = ? ORDER BY t.started_at, t.use_event_id`,
      )
      .all(sessionId) as unknown as (Omit<AnalysisCall, 'failed'> & { failed: number })[]
  ).map((row) => ({ ...row, failed: row.failed === 1 }));

  const moments = (
    db
      .prepare(
        `SELECT id AS eventId, ts, preview AS text, flags, (${REAL_PROMPT}) AS isPrompt
         FROM events
         WHERE session_id = ? AND agent_id IS NULL
           AND ((${REAL_PROMPT}) OR flags LIKE '%interrupted%' OR flags LIKE '%compaction%')
         ORDER BY ts, id`,
      )
      .all(sessionId) as { eventId: number; ts: number; text: string; flags: string; isPrompt: number }[]
  ).map(
    (row): AnalysisMoment => ({
      kind: row.isPrompt ? 'prompt' : row.flags.includes('interrupted') ? 'interrupt' : 'compaction',
      eventId: row.eventId,
      ts: row.ts,
      text: row.text,
    }),
  );

  return analyze({ calls, moments });
}
