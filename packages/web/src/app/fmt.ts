const TIME = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const DAY_TIME = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const FULL = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const COUNT = new Intl.NumberFormat();

export function time(ts: number | null): string {
  return ts ? TIME.format(ts) : '';
}

export function dayTime(ts: number | null): string {
  return ts ? DAY_TIME.format(ts) : '—';
}

export function fullTime(ts: number | null): string {
  return ts ? FULL.format(ts) : '—';
}

export function duration(ms: number | null): string {
  if (ms === null || ms < 0) return '';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function span(start: number | null, end: number | null): string {
  return start && end ? duration(end - start) : '—';
}

export function count(n: number): string {
  return COUNT.format(n);
}

export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`;
  return `${(n / 1e9).toFixed(1)}B`;
}

/** An estimated cost is marked with "~". */
export function cost(usd: number | null, estimated: unknown = false): string {
  if (usd === null) return '—';
  if (usd < 0.01) return '<$0.01';
  return (estimated ? '~' : '') + (usd < 100 ? `$${usd.toFixed(2)}` : `$${COUNT.format(Math.round(usd))}`);
}

/** Last two segments of the working directory, or the transcript folder name when it is unknown. */
export function projectLabel(cwd: string | null, projectDir: string): string {
  if (!cwd) return projectDir.replace(/^-/, '').split('-').slice(-2).join('-');
  const parts = cwd.split('/').filter(Boolean).slice(-2);
  // A generated parent folder (a UUID) says nothing; the last segment alone reads better.
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(parts[0] ?? '') ? (parts[1] ?? '') : parts.join('/');
}

export function shortPath(path: string, cwd: string | null): string {
  return cwd && path.startsWith(cwd + '/') ? path.slice(cwd.length + 1) : path;
}

export function bytes(n: number): string {
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)} kB`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
}
