import { homedir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { getAnalysis } from './analyze.ts';
import type { EventKind } from './api-types.ts';
import { getSession } from './queries.ts';
import { redact } from './redact.ts';

export interface ExportOptions {
  /** Mask secrets, e-mail addresses and the home directory. On unless set to false. */
  redact?: boolean;
  home?: string;
  /** Longest text kept per event. */
  maxChars?: number;
}

interface ExportRow {
  id: number;
  agentId: string | null;
  ts: number;
  kind: EventKind;
  subtype: string | null;
  toolName: string | null;
  isError: number;
  flags: string;
  preview: string;
  text: string;
  textLen: number;
}

const LABELS: Record<EventKind, string> = {
  user_text: 'user',
  assistant_text: 'assistant',
  thinking: 'thinking',
  tool_use: 'tool',
  tool_result: 'result',
  image: 'image',
  system: 'system',
  attachment: 'context',
};

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#f6f6f4,#131417);--panel:light-dark(#fff,#1a1c20);--border:light-dark(#e2e2dd,#2b2e35);
--text:light-dark(#1c1e22,#e4e6ea);--muted:light-dark(#6a6f78,#8d939e);--accent:light-dark(#2a5bd7,#7ea6ff);--tool:light-dark(#7440c4,#b89af7);
--err:light-dark(#bf3227,#ff8072);--err-bg:light-dark(#fdecea,#3a1f1d);--user-bg:light-dark(#e8eefc,#1f2a44)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:13px/1.5 system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}h1{font-size:20px;margin:0 0 4px}h2{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:28px 0 8px}
.muted{color:var(--muted)}.stats{display:flex;flex-wrap:wrap;gap:8px 28px;margin:16px 0 0;padding:0}.stats div{display:flex;flex-direction:column}
.stats dt{font-size:11px;color:var(--muted)}.stats dd{margin:0;font-size:16px;font-weight:600}
.notice{margin:16px 0 0;padding:8px 12px;border:1px solid var(--border);border-radius:6px;background:var(--panel)}
ul.signals{list-style:none;margin:0;padding:0;background:var(--panel);border:1px solid var(--border);border-radius:6px}
ul.signals li{padding:6px 12px;border-bottom:1px solid var(--border)}ul.signals li:last-child{border:0}ul.signals a{color:var(--accent)}
.log{background:var(--panel);border:1px solid var(--border);border-radius:6px;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace}
.ev{display:grid;grid-template-columns:70px 120px minmax(0,1fr);gap:0 10px;padding:3px 12px;border-bottom:1px solid var(--border)}
.ev:target{outline:2px solid var(--accent);outline-offset:-2px}.ev.sub{padding-left:32px}.ev.user_text{background:var(--user-bg)}
.ev.failed .kind,.ev.failed summary{color:var(--err)}.time{color:var(--muted)}.kind{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tool_use .kind{color:var(--tool)}.user_text .kind{color:var(--accent);font-weight:600}
summary{cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}details[open] summary{white-space:normal}
pre{margin:6px 0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}.one{overflow-wrap:anywhere;white-space:pre-wrap}
.flag{padding:0 6px;border-radius:4px;background:var(--err-bg);color:var(--err);font-size:11px;margin-left:6px}
`;

function esc(text: string): string {
  return text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
}

function label(row: ExportRow): string {
  if (row.kind === 'tool_use') return row.toolName ?? 'tool';
  if (row.kind === 'tool_result') return `↳ ${row.toolName ?? 'result'}`;
  if ((row.kind === 'system' || row.kind === 'attachment') && row.subtype) return row.subtype.replaceAll('_', ' ');
  return LABELS[row.kind];
}

function prettyInput(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return Object.entries(parsed)
      .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join('\n');
  } catch {
    return text; // cut off mid-JSON; show as stored
  }
}

function compactTokens(n: number): string {
  if (n < 1000) return String(n);
  return n < 1e6 ? `${(n / 1e3).toFixed(0)}k` : `${(n / 1e6).toFixed(1)}M`;
}

/**
 * Renders one session as a single self-contained HTML file: no scripts, no
 * network requests, readable anywhere. Returns null for an unknown session.
 */
export function exportSessionHtml(db: DatabaseSync, sessionId: string, opts: ExportOptions = {}): string | null {
  const session = getSession(db, sessionId);
  const analysis = getAnalysis(db, sessionId);
  if (!session || !analysis) return null;

  const masking = opts.redact !== false;
  const home = opts.home ?? homedir();
  const clean = (text: string) => esc(masking ? redact(text, { home }) : text);
  const maxChars = opts.maxChars ?? 6000;
  const time = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' });
  const clock = new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium', timeZone: 'UTC' });

  const rows = db
    .prepare(
      `SELECT id, agent_id AS agentId, ts, kind, subtype, tool_name AS toolName, is_error AS isError, flags,
              preview, text, text_len AS textLen
       FROM events
       WHERE session_id = ? AND kind <> 'attachment' AND NOT (kind = 'system' AND subtype = 'turn_duration')
       ORDER BY ts, id`,
    )
    .all(sessionId) as unknown as ExportRow[];

  const tokens = session.inputTokens + session.outputTokens + session.cacheReadTokens + session.cacheCreationTokens;
  const stats: [string, string][] = [
    ['Prompts', String(session.promptCount)],
    ['Tool calls', String(session.toolCount)],
    ['Failed calls', String(session.errorCount)],
    ['Subagents', String(session.agentCount)],
    ['Tokens', compactTokens(tokens)],
    ['Cost', session.costUsd === null ? '—' : `${session.costEstimated ? '~' : ''}$${session.costUsd.toFixed(2)}`],
  ];

  const out: string[] = [];
  out.push(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="color-scheme" content="light dark"><title>${clean(session.title)} · Agent Flight Recorder</title><style>${CSS}</style></head><body><main>`,
    `<h1>${clean(session.title)}</h1>`,
    `<div class="muted">${clean(session.cwd ?? session.projectDir)}${session.gitBranch ? ` · ${clean(session.gitBranch)}` : ''} · `,
    `${session.startedAt ? time.format(session.startedAt) : '?'} to ${session.endedAt ? time.format(session.endedAt) : '?'} UTC`,
    `${session.ccVersion ? ` · Claude Code ${esc(session.ccVersion)}` : ''}</div>`,
    `<dl class="stats">${stats.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`,
    `<p class="notice muted">Exported by Agent Flight Recorder. ${
      masking
        ? 'Common secret formats, e-mail addresses and the home directory were masked by pattern. Patterns miss things: read this file before sharing it.'
        : 'Nothing was masked in this export.'
    } Long events are cut to ${maxChars.toLocaleString('en-US')} characters.</p>`,
  );

  const strong = analysis.findings.filter((f) => f.severity > 1);
  if (strong.length) {
    out.push(`<h2>Review</h2><ul class="signals">`);
    if (analysis.hotspot) {
      out.push(
        `<li><a href="#e${analysis.hotspot.eventId}"><strong>Start here</strong></a>: ${analysis.hotspot.signals} signals within ${analysis.hotspot.calls} tool calls</li>`,
      );
    }
    for (const f of strong) {
      out.push(
        `<li><span class="muted">${time.format(f.ts)}</span> · <a href="#e${f.eventId}">${clean(f.title)}</a>${f.detail ? ` <span class="muted">${clean(f.detail)}</span>` : ''}</li>`,
      );
    }
    out.push(`</ul><p class="muted">Signals are heuristics. They mark places worth reading, not proven mistakes.</p>`);
  }

  out.push(`<h2>Log</h2><div class="log">`);
  for (const row of rows) {
    const full = row.kind === 'tool_use' ? prettyInput(row.text) : row.text;
    const cut = full.length > maxChars || row.textLen > row.text.length;
    const body = full.slice(0, maxChars);
    const flags = row.flags
      .split(',')
      .filter((f) => f && f !== 'meta')
      .map((f) => `<span class="flag">${esc(f.replaceAll('_', ' '))}</span>`)
      .join('');
    const classes = ['ev', row.kind, row.agentId ? 'sub' : '', row.isError ? 'failed' : ''].filter(Boolean).join(' ');
    const preview = clean(row.preview);
    const content =
      body && (body.length > 160 || body.includes('\n'))
        ? `<details><summary>${preview}${flags}</summary><pre>${clean(body)}${cut ? '\n… [cut]' : ''}</pre></details>`
        : `<div class="one">${body ? clean(body) : preview}${flags}</div>`;
    out.push(
      `<div class="${classes}" id="e${row.id}"><span class="time">${clock.format(row.ts)}</span><span class="kind">${esc(label(row))}</span>${content}</div>`,
    );
  }
  out.push(`</div></main></body></html>`);
  return out.join('\n');
}
