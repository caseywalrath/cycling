import { describe, it, expect } from 'vitest';
import { parsePlannedSet, resultHistory, nextTotal, autoResult, completedFromResult } from './plannedSet.js';

const FTP = 200;
// Reps as segments: [minutes, %FTP], 3 min rest between.
const ride = (id, date, name, reps, extra = {}) => {
  let t = 600;
  const segments = reps.map(([min, pct]) => {
    const s = { startSec: t, endSec: t + min * 60, avgWatts: FTP * pct / 100 };
    t += min * 60 + 180;
    return s;
  });
  return { id, date, name, rideType: 'Indoor', zone: 'sweetspot', intervalData: { category: 'sweetspot', segments }, ...extra };
};
const ftpFor = () => FTP;

describe('parsePlannedSet', () => {
  it('reads common workout names', () => {
    expect(parsePlannedSet('Sweet Spot 3x10 @ 90%')).toEqual({ reps: 3, minutes: 10, pct: 90 });
    expect(parsePlannedSet('SS 3 x 8min 88%')).toEqual({ reps: 3, minutes: 8, pct: 88 });
    expect(parsePlannedSet('VO2 10×1 @ 120%')).toEqual({ reps: 10, minutes: 1, pct: 120 });
    expect(parsePlannedSet('Endurance ride')).toBeNull();
    expect(parsePlannedSet(undefined)).toBeNull();
  });
});

describe('resultHistory', () => {
  const nov25 = ride(1, '2026-11-25', 'Sweet Spot 3x8 @ 88%', [[8, 89], [8, 89], [8, 88]]);
  const dec1 = ride(2, '2026-12-01', 'Sweet Spot 3x10 @ 90%', [[10, 90], [10, 90], [4, 90]]);
  const bailed = ride(3, '2026-12-03', 'Sweet Spot 3x10 @ 90%', [[10, 90], [5, 90]]);

  it('marks clean, faded and bailed against the last clean total', () => {
    const e = resultHistory([bailed, dec1, nov25], 'sweetspot', ftpFor);
    expect(e.map(x => x.result)).toEqual(['clean', 'faded', 'bailed']);
    expect(e[1].lastCleanSec).toBe(24 * 60);
    expect(e[1].doneSec).toBe(24 * 60);
  });

  it('does not count reps below the planned target', () => {
    const low = ride(4, '2026-12-01', 'Sweet Spot 3x10 @ 90%', [[10, 83], [10, 83], [10, 83]]);
    const e = resultHistory([nov25, low], 'sweetspot', ftpFor);
    expect(e[1].doneSec).toBe(0);
    expect(e[1].result).toBe('bailed');
  });

  it('calls a short first ride faded (no baseline yet)', () => {
    expect(resultHistory([dec1], 'sweetspot', ftpFor)[0].result).toBe('faded');
  });

  it('lets a manual override win', () => {
    const e = resultHistory([nov25, { ...dec1, resultOverride: 'clean' }], 'sweetspot', ftpFor);
    expect(e[1].result).toBe('clean');
    expect(e[1].overridden).toBe(true);
  });

  it('judges short-rep plans on total time', () => {
    // 30/30s merge into one long rep; total at target still counts as clean.
    expect(autoResult([{ seconds: 600, ratio: 1.2 }], { reps: 20, minutes: 0.5, pct: 120 }, null)).toBe('clean');
  });

  it('gives the next total by the rule', () => {
    expect(nextTotal(resultHistory([nov25], 'sweetspot', ftpFor))).toEqual({ minutes: 27, split: '3x9' });
    expect(nextTotal(resultHistory([nov25, dec1], 'sweetspot', ftpFor)).minutes).toBe(30);
    expect(nextTotal(resultHistory([nov25, dec1, bailed], 'sweetspot', ftpFor)).minutes).toBe(19);
  });

  it('maps results to completed for levels', () => {
    expect(completedFromResult('bailed')).toBe(false);
    expect(completedFromResult('faded')).toBe(true);
    expect(completedFromResult(null, false)).toBe(false);
  });
});

describe('Session 33: TrainerDay names', () => {
  it('reads names with no % and half reps', () => {
    expect(parsePlannedSet('Sweet Spot 3x8')).toEqual({ reps: 3, minutes: 8, pct: null });
    expect(parsePlannedSet('Sweet Spot 2.5x10')).toEqual({ reps: 2.5, minutes: 10, pct: null });
    expect(parsePlannedSet('Ride 2026-12-02')).toBeNull();
  });

  it('uses the zone floor when the plan has no %, and needs the half rep for clean', () => {
    const half = ride(5, '2026-12-02', 'Sweet Spot 2.5x10', [[10, 90], [10, 90], [4, 90]]);
    const prior = ride(6, '2026-11-25', 'Sweet Spot 3x8', [[8, 88], [8, 88], [8, 88]]);
    const e = resultHistory([prior, half], 'sweetspot', ftpFor);
    expect(e.map(x => x.result)).toEqual(['clean', 'faded']);
    expect(e[1].plannedSec).toBe(25 * 60);
    const fullHalf = ride(7, '2026-12-02', 'Sweet Spot 2.5x10', [[10, 90], [10, 90], [5, 90]]);
    expect(resultHistory([fullHalf], 'sweetspot', ftpFor)[0].result).toBe('clean');
  });
});
