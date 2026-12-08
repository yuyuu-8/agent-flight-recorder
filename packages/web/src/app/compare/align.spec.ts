import type { Step } from '@afr/api';
import { alignSteps } from './align';

const step = (name: string, target: string, eventId = 0): Step => ({ eventId, name, target, failed: false });

describe('alignSteps', () => {
  it('pairs shared steps and leaves the rest on one side', () => {
    const a = [step('Read', 'a.ts', 1), step('Edit', 'a.ts', 2), step('Bash', 'npm test', 3)];
    const b = [step('Read', 'a.ts', 11), step('Grep', 'foo', 12), step('Bash', 'npm test', 13)];
    expect(alignSteps(a, b).map((r) => [r.a?.eventId ?? null, r.b?.eventId ?? null])).toEqual([
      [1, 11],
      [2, null],
      [null, 12],
      [3, 13],
    ]);
  });

  it('handles an empty run and multi-line targets', () => {
    expect(alignSteps([], [step('Bash', 'ls', 1)])).toEqual([{ a: null, b: step('Bash', 'ls', 1) }]);
    const multi = step('Bash', 'echo a\necho b', 5);
    expect(alignSteps([multi], [{ ...multi, eventId: 6 }]).map((r) => [r.a?.eventId, r.b?.eventId])).toEqual([[5, 6]]);
  });
});
