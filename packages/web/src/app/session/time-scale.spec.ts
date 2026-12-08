import { TimeScale } from './time-scale';

describe('TimeScale', () => {
  const MIN = 60_000;
  // activity at 0, 30s, then a 2h pause, then two more points 10s apart
  const scale = new TimeScale([0, 30_000, 30_000 + 120 * MIN, 40_000 + 120 * MIN]);

  it('squeezes idle stretches to the cap', () => {
    expect(scale.total).toBe(30_000 + MIN + 10_000);
    expect(scale.toV(30_000)).toBe(30_000);
    expect(scale.toV(30_000 + 120 * MIN)).toBe(90_000);
    expect(scale.breaks).toEqual([{ v: 60_000, ms: 120 * MIN }]);
  });

  it('keeps order for times inside a squeezed stretch', () => {
    expect(scale.toV(30_000 + 10_000)).toBe(40_000);
    expect(scale.toV(30_000 + 60 * MIN)).toBe(90_000);
  });

  it('maps positions back to wall-clock time', () => {
    for (const t of [0, 12_345, 30_000, 30_000 + 120 * MIN, 35_000 + 120 * MIN]) {
      expect(scale.toTs(scale.toV(t))).toBe(t);
    }
  });

  it('handles empty and unsorted input', () => {
    expect(new TimeScale([]).toV(5)).toBe(0);
    expect(new TimeScale([5000, 1000, 1000]).total).toBe(4000);
  });
});
