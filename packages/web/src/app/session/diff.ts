export interface DiffLine {
  type: 'same' | 'add' | 'del' | 'gap';
  text: string;
}

/** Above this many line pairs the exact diff is skipped and the two sides are shown whole. */
const MAX_CELLS = 4_000_000;
const CONTEXT = 3;

function split(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

/** Line diff by longest common subsequence, after trimming the shared prefix and suffix. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = split(before);
  const b = split(after);

  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const out: DiffLine[] = a.slice(0, head).map((text) => ({ type: 'same', text }));

  if (midA.length * midB.length > MAX_CELLS) {
    out.push(...midA.map((text): DiffLine => ({ type: 'del', text })), ...midB.map((text): DiffLine => ({ type: 'add', text })));
  } else {
    const n = midA.length;
    const m = midB.length;
    const width = m + 1;
    // lcs[i * width + j] is the LCS length of midA[i..] and midB[j..]
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] =
          midA[i] === midB[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        out.push({ type: 'same', text: midA[i]! });
        i++;
        j++;
      } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
        out.push({ type: 'del', text: midA[i++]! });
      } else {
        out.push({ type: 'add', text: midB[j++]! });
      }
    }
    while (i < n) out.push({ type: 'del', text: midA[i++]! });
    while (j < m) out.push({ type: 'add', text: midB[j++]! });
  }

  out.push(...a.slice(a.length - tail).map((text): DiffLine => ({ type: 'same', text })));
  return out;
}

/** Keeps changed lines with a few lines of context and replaces long unchanged runs with a gap marker. */
export function collapse(lines: DiffLine[]): DiffLine[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, i) => {
    if (line.type === 'same') return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(lines.length - 1, i + CONTEXT); k++) keep[k] = 1;
  });
  const out: DiffLine[] = [];
  let hidden = 0;
  lines.forEach((line, i) => {
    if (keep[i]) {
      if (hidden) out.push({ type: 'gap', text: `${hidden} unchanged ${hidden === 1 ? 'line' : 'lines'}` });
      hidden = 0;
      out.push(line);
    } else hidden++;
  });
  if (hidden && out.length) out.push({ type: 'gap', text: `${hidden} unchanged ${hidden === 1 ? 'line' : 'lines'}` });
  return out;
}

export interface FileDiff {
  path: string;
  lines: DiffLine[];
  added: number;
  removed: number;
}

function build(path: string, before: string, after: string): FileDiff {
  const lines = diffLines(before, after);
  return {
    path,
    lines: collapse(lines),
    added: lines.filter((l) => l.type === 'add').length,
    removed: lines.filter((l) => l.type === 'del').length,
  };
}

/** Diffs for the file-changing tools; null when the input is not one of them. */
export function toolDiffs(toolName: string | null, input: unknown): FileDiff[] | null {
  if (typeof input !== 'object' || input === null) return null;
  const obj = input as Record<string, unknown>;
  const path = typeof obj['file_path'] === 'string' ? obj['file_path'] : '';
  const text = (v: unknown) => (typeof v === 'string' ? v : null);

  if (toolName === 'Edit') {
    const before = text(obj['old_string']);
    const after = text(obj['new_string']);
    return before !== null && after !== null ? [build(path, before, after)] : null;
  }
  if (toolName === 'MultiEdit' && Array.isArray(obj['edits'])) {
    const diffs = obj['edits'].flatMap((edit) => {
      const before = text((edit as Record<string, unknown> | null)?.['old_string']);
      const after = text((edit as Record<string, unknown> | null)?.['new_string']);
      return before !== null && after !== null ? [build(path, before, after)] : [];
    });
    return diffs.length ? diffs : null;
  }
  if (toolName === 'Write') {
    const content = text(obj['content']);
    return content !== null ? [build(path, '', content)] : null;
  }
  return null;
}
