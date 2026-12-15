import { describe, it, expect } from 'vitest';
import { trainingResponse, effortSignal, efficiencySignal } from './response.js';

const NOW = new Date(2026, 5, 30, 12);
const ymd = (daysBack) => { const d = new Date(2026, 5, 30 - daysBack); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// Indoor endurance ride: expected RPE 4 (60 min, no long-ride bump).
const rated = (daysBack, rpe) => ({ date: ymd(daysBack), rideType: 'Indoor', zone: 'endurance', duration: 60, rpe });
// Easy steady ride with EF = np / avgHr.
const easy = (daysBack, np, hr) => ({ date: ymd(daysBack), normalizedPower: np, intensityFactor: 0.65, duration: 60, hrStats: { avg: hr } });

describe('trainingResponse (Session 36)', () => {
  it('returns null with no usable data', () => {
    expect(trainingResponse([], 'Optimal', NOW)).toBeNull();
    expect(trainingResponse([rated(1, 6), rated(2, 6)], 'Optimal', NOW)).toBeNull(); // only 2 rated
  });

  it('effort: rides rated well above expected is a strain sign', () => {
    const s = effortSignal([rated(1, 6), rated(3, 6), rated(5, 5)], new Date(2026, 5, 30));
    expect(s.score).toBe(-1);
    expect(s.value).toBe(1.7);
  });

  it('effort ignores ratings older than 3 weeks', () => {
    expect(effortSignal([rated(1, 6), rated(30, 6), rated(40, 6)], new Date(2026, 5, 30))).toBeNull();
  });

  it('efficiency: recent EF up 5% vs the 8 weeks before is good', () => {
    const h = [easy(3, 168, 140), easy(10, 168, 140), easy(40, 160, 140), easy(60, 160, 140)];
    const s = efficiencySignal(h, new Date(2026, 5, 30));
    expect(s.score).toBe(1);
    expect(s.value).toBe(5.3); // EF rounds to 1.20 vs 1.14
  });

  it('strain under heavy load advises easier days', () => {
    const r = trainingResponse([rated(1, 6), rated(3, 7), rated(5, 6)], 'Optimal', NOW);
    expect(r.label).toBe('Showing strain');
    expect(r.advice).toMatch(/easier day/);
  });

  it('good response while fresh suggests a hard session', () => {
    const r = trainingResponse([rated(1, 3), rated(3, 3), rated(5, 3)], 'Fresh', NOW);
    expect(r.label).toBe('Responding well');
    expect(r.advice).toMatch(/hard session/);
  });

  it('mixed signals cancel to Holding steady', () => {
    const h = [rated(1, 6), rated(3, 6), rated(5, 6), easy(3, 168, 140), easy(10, 168, 140), easy(40, 160, 140), easy(60, 160, 140)];
    const r = trainingResponse(h, 'Grey Zone', NOW);
    expect(r.label).toBe('Holding steady');
    expect(r.signals).toHaveLength(2);
  });
});
