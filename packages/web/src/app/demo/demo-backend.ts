import { HttpErrorResponse, HttpInterceptorFn, HttpRequest, HttpResponse } from '@angular/common/http';
import type {
  AiReviewEstimate,
  Analysis,
  ContextBlob,
  ContextSnapshot,
  EventBody,
  EventRow,
  ProjectSummary,
  SearchHit,
  SessionDetail,
  SessionSort,
  SessionSummary,
  Step,
  Timeline,
} from '@afr/api';
import { from, Observable, switchMap, throwError, of } from 'rxjs';

/** What `scripts/demo-site.mjs` saves from a real index of the demo transcripts. */
export interface DemoData {
  projects: ProjectSummary[];
  sessions: SessionSummary[];
  /** Per session: the text the list filter matches against. */
  filterText: Record<string, string>;
  detail: Record<string, SessionDetail>;
  timeline: Record<string, Timeline>;
  analysis: Record<string, Analysis>;
  steps: Record<string, Step[]>;
  review: Record<string, AiReviewEstimate>;
  /** Per session: every event of every agent, in log order. */
  events: Record<string, EventRow[]>;
  bodies: Record<string, EventBody>;
  contexts: Record<string, ContextSnapshot>;
  blobs: Record<string, ContextBlob>;
  /** Search hits without their snippet, with the indexed text instead. */
  fts: (Omit<SearchHit, 'snippet'> & { text: string })[];
}

let data: Promise<DemoData> | undefined;
const load = (): Promise<DemoData> => (data ??= fetch('demo-data.json').then((r) => r.json() as Promise<DemoData>));

const total = (s: SessionSummary): number => s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheCreationTokens;
const SORTS: Record<SessionSort, (a: SessionSummary, b: SessionSummary) => number> = {
  recent: (a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0),
  cost: (a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1),
  tokens: (a, b) => total(b) - total(a),
  errors: (a, b) => b.errorCount - a.errorCount,
  events: (a, b) => b.eventCount - a.eventCount,
};

const NOT_FOUND = Symbol('not found');

function sessions(d: DemoData, q: URLSearchParams) {
  const project = q.get('project');
  const text = q.get('q')?.trim().toLowerCase();
  const items = d.sessions
    .filter((s) => (!project || s.projectDir === project) && (!text || d.filterText[s.id]?.toLowerCase().includes(text)))
    .sort((a, b) => (SORTS[q.get('sort') as SessionSort] ?? SORTS.recent)(a, b) || a.id.localeCompare(b.id));
  return { total: items.length, items };
}

function events(d: DemoData, id: string, q: URLSearchParams) {
  const agent = q.get('agent') ?? 'main';
  const hideNoise = q.get('hideNoise') === '1';
  const all = d.events[id] ?? [];
  const rows = all.filter(
    (e) =>
      (agent === 'all' || (agent === 'main' ? e.agentId === null : e.agentId === agent)) &&
      !(hideNoise && (e.kind === 'attachment' || (e.kind === 'system' && e.subtype === 'turn_duration'))),
  );
  const offset = Number(q.get('offset')) || 0;
  const page = { total: rows.length, offset, items: rows.slice(offset, offset + (Number(q.get('limit')) || 200)) };
  if (!q.has('locate')) return page;
  const target = all.find((e) => e.id === Number(q.get('locate')));
  const located = target ? rows.filter((e) => e.ts < target.ts || (e.ts === target.ts && e.id < target.id)).length : null;
  return { ...page, located };
}

const WORD = /[\p{L}\p{N}]+/gu;

/** Every word must occur; the last one may be a prefix. The server uses SQLite full-text search for this. */
function search(d: DemoData, query: string, limit: number): SearchHit[] {
  const words = (query.toLowerCase().match(WORD) ?? []) as string[];
  if (words.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const { text, ...hit } of d.fts) {
    const tokens = [...text.matchAll(WORD)];
    const lower = tokens.map((t) => t[0].toLowerCase());
    const matches = (word: string, last: boolean, token: string) => (last ? token.startsWith(word) : token === word);
    if (!words.every((w, i) => lower.some((t) => matches(w, i === words.length - 1, t)))) continue;

    const isHit = lower.map((t) => words.some((w, i) => matches(w, i === words.length - 1, t)));
    const first = isHit.indexOf(true);
    const start = Math.max(0, first - 8);
    const end = Math.min(tokens.length, start + 24);
    let snippet = start > 0 ? '…' : '';
    for (let i = start; i < end; i++) {
      const token = tokens[i]!;
      const next = i + 1 < end ? tokens[i + 1]!.index : token.index + token[0].length;
      snippet += (isHit[i] ? `\u0001${token[0]}\u0002` : token[0]) + text.slice(token.index + token[0].length, next);
    }
    hits.push({ ...hit, snippet: snippet + (end < tokens.length ? '…' : '') });
  }
  return hits.sort((a, b) => b.ts - a.ts).slice(0, limit);
}

function answer(d: DemoData, req: HttpRequest<unknown>): unknown {
  const url = new URL(req.urlWithParams, 'http://demo');
  const path = url.pathname.split('/').slice(2).map(decodeURIComponent);
  const [root, a, b] = path;

  if (req.method === 'POST') {
    if (root === 'reindex') return {};
    throw new HttpErrorResponse({
      status: 503,
      url: req.url,
      error: { error: 'This demo has no server behind it. Run the viewer on your own machine to ask Claude for a review.' },
    });
  }
  if (root === 'projects') return d.projects;
  if (root === 'search') return search(d, url.searchParams.get('q') ?? '', Number(url.searchParams.get('limit')) || 100);
  if (root === 'sessions' && a === undefined) return sessions(d, url.searchParams);
  if (root === 'sessions' && a !== undefined) {
    if (b === undefined) return d.detail[a] ?? NOT_FOUND;
    if (b === 'events') return events(d, a, url.searchParams);
    if (b === 'timeline') return d.timeline[a] ?? NOT_FOUND;
    if (b === 'analysis') return d.analysis[a] ?? NOT_FOUND;
    if (b === 'steps') return d.steps[a] ?? NOT_FOUND;
    if (b === 'ai-review') return d.review[a] ?? NOT_FOUND;
  }
  if (root === 'events' && b === 'body') return d.bodies[a!] ?? NOT_FOUND;
  if (root === 'events' && b === 'context') return d.contexts[a!] ?? NOT_FOUND;
  if (root === 'context') return d.blobs[`${a}/${b}`] ?? NOT_FOUND;
  return NOT_FOUND;
}

/** Answers every `/api` request from the saved snapshot, so the app runs as a static site. */
export const demoBackend: HttpInterceptorFn = (req, next): Observable<never> | ReturnType<typeof next> => {
  if (!req.url.startsWith('/api/')) return next(req);
  return from(load()).pipe(
    switchMap((d) => {
      try {
        const body = answer(d, req);
        if (body === NOT_FOUND) {
          return throwError(() => new HttpErrorResponse({ status: 404, url: req.url, error: { error: 'Not in the demo data.' } }));
        }
        return of(new HttpResponse({ status: 200, url: req.url, body: structuredClone(body) }));
      } catch (err) {
        return throwError(() => err);
      }
    }),
  );
};
