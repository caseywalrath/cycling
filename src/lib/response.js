// Training response (Session 36): is the body keeping up with the load? The training-status
// label only knows how much was ridden (TSS); this reads how the rider is coping, from data the
// app already has:
//  - effort: recent RPE vs what each ride should have felt like (expectedRpe)
//  - efficiency: power per heartbeat (efficiencyFactor) on easy steady rides, last 4 weeks vs
//    the 8 weeks before
//  - HR drift: aerobicDecoupling on long steady rides in the last 6 weeks
// Each signal is good (+1), neutral (0) or a strain sign (-1), or missing when there isn't
// enough data. The verdict is their sum, then combined with the load label into one sentence.
import { parseDateLocal } from './dates.js';
import { recentRpeGaps, efficiencyFactor, aerobicDecoupling } from './analysis.js';

export const RESPONSE_RPE_DAYS = 21;
export const RESPONSE_RPE_MIN_RIDES = 3;
export const RESPONSE_RPE_HARDER = 1;     // mean gap at/above this = strain
export const RESPONSE_RPE_EASIER = -0.5;  // mean gap at/below this = good
export const RESPONSE_EF_RECENT_DAYS = 28;
export const RESPONSE_EF_BASE_DAYS = 84;  // baseline: days 29-84 back
export const RESPONSE_EF_MIN_RIDES = 2;   // in each window
export const RESPONSE_EF_CHANGE_PCT = 3;
export const RESPONSE_DRIFT_DAYS = 42;
export const RESPONSE_DRIFT_GOOD = 5;
export const RESPONSE_DRIFT_BAD = 8;

const HEAVY_LABELS = ['Optimal', 'High Risk', 'Building (Heavy Load)', 'Building'];

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const daysAgo = (date, today) => Math.round((today - parseDateLocal(date)) / 86400000);

const signed = (n) => `${n > 0 ? '+' : ''}${n}`;

export const effortSignal = (history, today) => {
  const gaps = recentRpeGaps(history, 10).filter(g => daysAgo(g.ride.date, today) <= RESPONSE_RPE_DAYS).slice(0, 5);
  if (gaps.length < RESPONSE_RPE_MIN_RIDES) return null;
  const mean = Math.round((gaps.reduce((s, g) => s + g.gap, 0) / gaps.length) * 10) / 10;
  const score = mean >= RESPONSE_RPE_HARDER ? -1 : mean <= RESPONSE_RPE_EASIER ? 1 : 0;
  const text = score < 0 ? `rides felt ${mean} harder than expected`
    : score > 0 ? `rides felt ${Math.abs(mean)} easier than expected`
    : 'rides felt about as expected';
  return { id: 'effort', label: 'Effort', score, text: `${text} (last ${gaps.length} rated)`, value: mean };
};

export const efficiencySignal = (history, today) => {
  const recent = [], base = [];
  (history || []).forEach(w => {
    if (!w.date) return;
    const ef = efficiencyFactor(w);
    if (ef == null) return;
    const d = daysAgo(w.date, today);
    if (d < 0) return;
    if (d <= RESPONSE_EF_RECENT_DAYS) recent.push(ef);
    else if (d <= RESPONSE_EF_BASE_DAYS) base.push(ef);
  });
  if (recent.length < RESPONSE_EF_MIN_RIDES || base.length < RESPONSE_EF_MIN_RIDES) return null;
  const change = Math.round(((median(recent) - median(base)) / median(base)) * 1000) / 10;
  const score = change >= RESPONSE_EF_CHANGE_PCT ? 1 : change <= -RESPONSE_EF_CHANGE_PCT ? -1 : 0;
  return { id: 'efficiency', label: 'Efficiency', score, text: `${signed(change)}% power per heartbeat on easy rides vs the 8 weeks before`, value: change };
};

export const driftSignal = (history, today) => {
  const drifts = (history || [])
    .filter(w => w.date && daysAgo(w.date, today) >= 0 && daysAgo(w.date, today) <= RESPONSE_DRIFT_DAYS)
    .map(aerobicDecoupling)
    .filter(v => v != null);
  if (drifts.length === 0) return null;
  const m = Math.round(median(drifts) * 10) / 10;
  const score = m < RESPONSE_DRIFT_GOOD ? 1 : m > RESPONSE_DRIFT_BAD ? -1 : 0;
  return { id: 'drift', label: 'HR drift', score, text: `${m}% on long steady rides (${drifts.length} in 6 weeks)`, value: m };
};

// statusLabel: the getTrainingStatus label. Returns null when no signal has enough data.
export const trainingResponse = (history, statusLabel, now = new Date()) => {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const signals = [effortSignal(history, today), efficiencySignal(history, today), driftSignal(history, today)].filter(Boolean);
  if (signals.length === 0) return null;
  const score = signals.reduce((s, x) => s + x.score, 0);
  const heavy = HEAVY_LABELS.includes(statusLabel);
  const overreach = statusLabel === 'High Risk';

  let verdict;
  if (score > 0) verdict = { label: 'Responding well', color: '#22C55E' };
  else if (score < 0) verdict = { label: 'Showing strain', color: '#F97316' };
  else verdict = { label: 'Holding steady', color: '#9CA3AF' };

  let advice;
  if (score < 0 && heavy) advice = 'Fatigue is outpacing recovery: an easier day or two would help.';
  else if (score < 0) advice = 'Signs of strain without heavy load: could be sleep, heat, illness or life stress.';
  else if (score > 0 && overreach) advice = 'Coping with a big load for now, but it is a lot: plan some easier days soon.';
  else if (score > 0 && heavy) advice = 'The load is being absorbed: keep going.';
  else if (score > 0) advice = 'Fresh and responding well: a good time for a hard session.';
  else if (heavy) advice = 'No clear signs either way: keep an eye on how rides feel.';
  else advice = 'No clear signs either way.';

  return { ...verdict, score, advice, signals };
};
