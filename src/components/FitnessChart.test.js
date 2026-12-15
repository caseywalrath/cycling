import { describe, it, expect } from 'vitest';
import { toWeeklyPoints } from './FitnessChart.jsx';

const day = (i, tsb) => ({ date: `2026-01-${String(i).padStart(2, '0')}`, ctl: i, atl: i * 2, tsb });

describe('toWeeklyPoints (Session 35)', () => {
  it('counts weeks back from the newest day; partial week is the oldest', () => {
    const daily = Array.from({ length: 10 }, (_, k) => day(k + 1, k + 1));
    const w = toWeeklyPoints(daily);
    expect(w).toHaveLength(2);
    expect(w[0]).toMatchObject({ startDate: '2026-01-01', date: '2026-01-03', ctl: 3, atl: 6, tsb: 2 });
    expect(w[1]).toMatchObject({ startDate: '2026-01-04', date: '2026-01-10', ctl: 10, atl: 20, tsb: 7 });
  });
  it('returns nothing for no days', () => {
    expect(toWeeklyPoints([])).toEqual([]);
  });
});
