import type { DatabaseSync } from 'node:sqlite';
import { getAnalysis } from './analyze.ts';
import type { Analysis, SessionDigest } from './api-types.ts';
import { REAL_PROMPT } from './indexer.ts';
import { getSession } from './queries.ts';
import { redact } from './redact.ts';

/**
 * A session written out as text a model can review: every prompt, every step
 * with its outcome, and the trouble signals the heuristics found. Each line
 * starts with the event id, so the review can point back into the log.
 *
 * A long session does not fit in one request at a sensible price, so quiet
 * stretches (steps that worked, far from any prompt, failure or signal) are
 * folded into one summary line each. Nothing is cut without saying so.
 */

export interface DigestOptions {
  /** Upper bound for the digest, in characters. */
  maxChars?: number;
  /** Mask secrets and e-mail addresses. On by default: the digest leaves the machine. */
  redact?: boolean;
  home?: string;
}

interface Row {
  id: number;
  ts: number;
  kind: string;
  flags: string;
  toolName: string | null;
  text: string;
  isPrompt: number;
  target: string | null;
  failed: number | null;
  denied: string | null;
  durationMs: number | null;
  hasResult: number;
  resultText: string | null;
}

interface Line {
  eventId: number;
  text: string;
  /** Kept even when the digest has to shrink. */
  keep: boolean;
  /** Tool name, for the summary of a folded stretch. */
  tool: string | null;
}

interface Limits {
  prompt: number;
  assistant: number;
  thinking: number;
  target: number;
  failure: number;
  /** Lines kept on each side of a line that matters. */
  radius: number;
}

export const DIGEST_MAX_CHARS = 400_000;
const MIN_FOLD = 4;
const HOTSPOT_LINES = 60;
const LEVELS: Limits[] = [
  { prompt: 4000, assistant: 700, thinking: 300, target: 240, failure: 700, radius: 6 },
  { prompt: 2000, assistant: 300, thinking: 0, target: 160, failure: 400, radius: 3 },
  { prompt: 1000, assistant: 160, thinking: 0, target: 100, failure: 240, radius: 1 },
];

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const seconds = (ms: number | null) => (ms === null || ms < 0 ? '' : ms < 1000 ? ` ${ms}ms` : ` ${(ms / 1000).toFixed(1)}s`);

function toLine(row: Row, limits: Limits): Line | null {
  const line = (text: string, keep: boolean, tool: string | null = null): Line => ({ eventId: row.id, text: `[e${row.id}] ${text}`, keep, tool });
  const flags = row.flags ? row.flags.split(',') : [];

  switch (row.kind) {
    case 'user_text':
      if (flags.includes('compact_summary')) return line('— context was compacted here; the agent continued from a summary —', true);
      if (flags.includes('interrupted')) return line('(the user interrupted the agent)', true);
      return row.isPrompt ? line(`USER: ${clip(row.text, limits.prompt)}`, true) : null;
    case 'assistant_text':
      if (flags.includes('api_error')) return line(`API error: ${clip(row.text, limits.failure)}`, true);
      return row.text.trim() ? line(`ASSISTANT: ${clip(row.text, limits.assistant)}`, false) : null;
    case 'thinking':
      return limits.thinking && row.text.trim() ? line(`(thinking) ${clip(row.text, limits.thinking)}`, false) : null;
    case 'tool_use': {
      const call = `${row.toolName ?? 'tool'} ${clip(row.target ?? row.text, limits.target)}`;
      if (row.denied) return line(`${call} → DENIED by the user or a permission rule`, true);
      if (row.failed) return line(`${call} → FAILED${seconds(row.durationMs)}: ${clip(row.resultText ?? '', limits.failure)}`, true);
      if (!row.hasResult) return line(`${call} → no result recorded`, true);
      return line(`${call} → ok${seconds(row.durationMs)}`, false, row.toolName);
    }
    case 'system':
      if (flags.includes('compaction')) return line('— context compacted —', true);
      if (flags.includes('api_error')) return line(`API error: ${clip(row.text, limits.failure)}`, true);
      if (flags.includes('refusal')) return line('(the model refused; the harness fell back to another model)', true);
      return null;
    default:
      return null;
  }
}

/** Folds quiet stretches into one line each. Returns the lines and how many events were folded. */
export function foldQuiet(lines: Line[], focus: Set<number>, radius: number): { lines: string[]; folded: number } {
  const near = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, i) => {
    if (!line.keep && !focus.has(line.eventId)) return;
    for (let k = Math.max(0, i - radius); k <= Math.min(lines.length - 1, i + radius); k++) near[k] = true;
  });

  const out: string[] = [];
  let folded = 0;
  for (let i = 0; i < lines.length; ) {
    if (near[i]) {
      out.push(lines[i++]!.text);
      continue;
    }
    let end = i;
    while (end < lines.length && !near[end]) end++;
    const run = lines.slice(i, end);
    if (run.length < MIN_FOLD) {
      out.push(...run.map((line) => line.text));
    } else {
      const tools = new Map<string, number>();
      for (const line of run) if (line.tool) tools.set(line.tool, (tools.get(line.tool) ?? 0) + 1);
      const names = [...tools].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name}×${n}`);
      out.push(`[e${run[0]!.eventId}–e${run.at(-1)!.eventId}] … ${run.length} quiet steps folded${names.length ? `: ${names.join(', ')}` : ''}`);
      folded += run.length;
    }
    i = end;
  }
  return { lines: out, folded };
}

function header(db: DatabaseSync, sessionId: string, analysis: Analysis): string[] {
  const s = getSession(db, sessionId)!;
  const minutes = s.startedAt && s.endedAt ? Math.round((s.endedAt - s.startedAt) / 60_000) : null;
  const out = [
    `Session: ${s.title.replace(/\s+/g, ' ').slice(0, 160)}`,
    `Working directory: ${s.cwd ?? 'unknown'}${s.gitBranch ? ` (branch ${s.gitBranch})` : ''}`,
    `Size: ${s.promptCount} prompts, ${s.toolCount} tool calls (${s.errorCount} failed), ${s.agentCount} subagents${minutes === null ? '' : `, ${minutes} min from first to last event`}`,
    `Models: ${s.models.map((m) => m.model).join(', ') || 'unknown'}`,
  ];
  if (s.linesAdded !== null) out.push(`Lines changed: +${s.linesAdded} −${s.linesRemoved ?? 0}`);

  out.push('', '## Signals found by heuristics (they may be wrong)');
  if (analysis.findings.length === 0) out.push('none');
  for (const f of analysis.findings.slice(0, 80)) out.push(`[e${f.eventId}] ${f.kind} (severity ${f.severity}): ${f.title}. ${f.detail}`);
  if (analysis.findings.length > 80) out.push(`… and ${analysis.findings.length - 80} more`);
  if (analysis.hotspot) out.push(`Densest stretch of signals starts at [e${analysis.hotspot.eventId}].`);
  return out;
}

/** Builds the digest of the main agent's work. Returns null for an unknown session. */
export function buildDigest(db: DatabaseSync, sessionId: string, opts: DigestOptions = {}): SessionDigest | null {
  const analysis = getAnalysis(db, sessionId);
  if (!analysis) return null;
  const maxChars = opts.maxChars ?? DIGEST_MAX_CHARS;

  const rows = db
    .prepare(
      `SELECT e.id, e.ts, e.kind, e.flags, e.tool_name AS toolName, substr(e.text, 1, 4200) AS text,
              (${REAL_PROMPT.replaceAll(/\b(kind|agent_id|flags|preview)\b/g, 'e.$1')}) AS isPrompt,
              t.target, t.is_error AS failed, t.denied, t.ended_at - t.started_at AS durationMs,
              t.result_event_id IS NOT NULL AS hasResult,
              CASE WHEN t.is_error = 1 THEN (SELECT substr(r.text, 1, 1200) FROM events r WHERE r.id = t.result_event_id) END AS resultText
       FROM events e
       LEFT JOIN tool_calls t ON e.kind = 'tool_use' AND t.session_id = e.session_id AND t.tool_use_id = e.tool_use_id
       WHERE e.session_id = ? AND e.agent_id IS NULL AND e.kind IN ('user_text', 'assistant_text', 'thinking', 'tool_use', 'system')
       ORDER BY e.ts, e.id`,
    )
    .all(sessionId) as unknown as Row[];

  const head = header(db, sessionId, analysis);
  const focusIds = new Set(analysis.findings.map((f) => f.eventId));
  const mask = (text: string) => (opts.redact === false ? text : redact(text, { home: opts.home }));

  let result: SessionDigest | null = null;
  for (const [level, limits] of LEVELS.entries()) {
    const lines = rows.map((row) => toLine(row, limits)).filter((line): line is Line => line !== null);

    // The stretch after the hotspot is where a reviewer reads closely, so it stays whole.
    const focus = new Set(focusIds);
    const start = analysis.hotspot ? lines.findIndex((line) => line.eventId >= analysis.hotspot!.eventId) : -1;
    if (start !== -1) for (const line of lines.slice(start, start + HOTSPOT_LINES)) focus.add(line.eventId);

    const body = level === 0 ? { lines: lines.map((line) => line.text), folded: 0 } : foldQuiet(lines, focus, limits.radius);
    const text = mask([...head, '', '## What happened, in order', ...body.lines].join('\n'));
    result = { text, events: lines.length, folded: body.folded, truncated: false };
    if (text.length <= maxChars) return result;
  }

  // Still too long: keep the start and the end, and say what is missing.
  const digest = result!;
  const keepHead = Math.floor(maxChars * 0.35);
  const keepTail = maxChars - keepHead;
  const cut = digest.text.length - maxChars;
  return {
    ...digest,
    truncated: true,
    text: `${digest.text.slice(0, keepHead)}\n\n[… ${cut} characters from the middle of the session were left out to fit the size limit …]\n\n${digest.text.slice(-keepTail)}`,
  };
}

export const REVIEW_SYSTEM = `You review recordings of an AI coding agent at work and explain where a run went wrong.

You get a digest of one session: the user's prompts, each step the agent took with its outcome, and signals that simple heuristics flagged. Lines start with an event id such as [e1234]. Quiet stretches may be folded into one line. Secrets are masked.

Judge the run on what the user asked for. Look for the first point where the agent's work stopped serving that request: a wrong assumption, a failure it misread or ignored, repeated attempts without new information, drifting to another task, undoing its own work, or stopping early. Later trouble is often a consequence of that point, so separate the cause from its symptoms.

Then say what the agent was missing at that moment. Be concrete: a fact about the codebase, a constraint the user had in mind, the output of a command it never ran, a file it did not read, an instruction that was ambiguous. Prefer what the digest shows: the user's corrections are the strongest evidence.

Many sessions go fine. If this one did, say so and return no turning points. Do not invent problems, and do not repeat the heuristic signals unless the steps support them. When the digest does not show enough to tell, say that instead of guessing.

Refer to events only by ids that appear in the digest. Write for the developer who ran the session: plain, specific, no preamble.`;

export const reviewUserMessage = (digest: string) => `Review this session.\n\n<session_digest>\n${digest}\n</session_digest>`;
