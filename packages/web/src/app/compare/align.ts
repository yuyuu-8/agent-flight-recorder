import type { Step } from '@afr/api';
import { diffLines } from '../session/diff';

export interface AlignedRow {
  /** The step in the first run, or null when only the second run has it. */
  a: Step | null;
  b: Step | null;
}

function key(step: Step): string {
  return `${step.name} ${step.target}`.replace(/\n/g, ' ');
}

/**
 * Lines up the tool calls of two runs by their longest common subsequence:
 * a step is "the same" when both runs called the same tool on the same target.
 */
export function alignSteps(a: Step[], b: Step[]): AlignedRow[] {
  const lines = diffLines(a.map(key).join('\n'), b.map(key).join('\n'));
  const rows: AlignedRow[] = [];
  let ia = 0;
  let ib = 0;
  for (const line of lines) {
    if (line.type === 'same') rows.push({ a: a[ia++] ?? null, b: b[ib++] ?? null });
    else if (line.type === 'del') rows.push({ a: a[ia++] ?? null, b: null });
    else rows.push({ a: null, b: b[ib++] ?? null });
  }
  return rows;
}
