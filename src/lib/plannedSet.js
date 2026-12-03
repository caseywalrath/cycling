// Planned main set and the Clean / Faded / Bailed result of a key ride (Session 32).
//
// A ride's plan is { reps, minutes, pct } ("3x10 @ 90%"), saved on the ride as `planned` or read
// from its name. The result is worked out from the ride's in-zone reps every time it is needed
// (never stored), because Faded vs Bailed depends on the last clean ride before it. Only a manual
// override (`resultOverride`) is saved.
import { workReps, ZONE_SET_TOLERANCE } from './progression.js';
import { ZONE_BOUNDS, getZoneName } from './zones.js';

export const RESULTS = ['clean', 'faded', 'bailed'];
export const RESULT_LABEL = { clean: 'Clean', faded: 'Faded', bailed: 'Bailed' };

// A rep counts toward the plan when it averages at least the planned % minus this (0.03 = 3% FTP).
export const PLAN_PCT_TOLERANCE = 0.03;
// A rep counts as full length when it is no more than this many seconds short of the plan.
export const REP_LENGTH_TOLERANCE_SEC = 30;
// Planned reps shorter than this are judged on total minutes only: short rests (60 s or less)
// merge reps together, so single rep lengths can't be read.
export const SHORT_REP_MINUTES = 2;

// The rule the plan progresses by: clean adds, faded repeats, bailed drops from the last clean total.
export const NEXT_CLEAN_ADD_MIN = 3;
export const NEXT_BAILED_DROP_MIN = 5;

// "3x10 @ 90%", "2.5x10" (two and a half reps), "3 x 8min 88%". The % is optional (Session 33):
// TrainerDay names like "Sweet Spot 3x8" have none, and the zone's floor is used instead.
const PLAN_RE = /(?:^|[^\d.])(\d{1,2}(?:\.5)?)\s*[x×]\s*(\d{1,3}(?:\.\d+)?)(?![\d.])\s*(?:min(?:ute)?s?\b|m\b|')?(?:\s*(?:@|at)?\s*(\d{2,3})\s*%)?/i;

// "Sweet Spot 3x10 @ 90%" → { reps: 3, minutes: 10, pct: 90 }; "Sweet Spot 3x8" → pct null.
// null when the name has no plan.
export const parsePlannedSet = (name) => {
  const m = typeof name === 'string' ? name.match(PLAN_RE) : null;
  if (!m) return null;
  const reps = Number(m[1]);
  const minutes = Number(m[2]);
  const pct = m[3] != null ? Number(m[3]) : null;
  if (!(reps > 0 && minutes > 0)) return null;
  if (pct != null && !(pct >= 40 && pct <= 200)) return null;
  return { reps, minutes, pct };
};

// A usable { reps, minutes, pct } (pct may be null = the zone's floor) or null.
export const cleanPlanned = (p) => {
  if (!p) return null;
  const reps = Number(p.reps);
  const minutes = Number(p.minutes);
  const pct = p.pct === '' || p.pct == null ? null : Number(p.pct);
  if (!(reps > 0 && minutes > 0)) return null;
  return { reps, minutes, pct: pct > 0 ? pct : null };
};

// The ride's plan: the saved one, else read from its name.
export const plannedFor = (ride) => cleanPlanned(ride?.planned) || parsePlannedSet(ride?.name);

export const plannedSeconds = (p) => p.reps * p.minutes * 60;

// "3x10 @ 90%", or "3x8 @ Sweet Spot" when the plan has no %.
export const formatPlanned = (p, zone = null) =>
  `${p.reps}x${String(p.minutes)} @ ${p.pct != null ? `${p.pct}%` : (zone ? getZoneName(zone) : 'zone')}`;

// Lowest average (fraction of FTP) a rep may have to count: planned % − 3%, or without a % the
// zone's floor − 3% (the same filter progression levels use).
export const planFloor = (planned, zone) => {
  if (planned.pct != null) return planned.pct / 100 - PLAN_PCT_TOLERANCE;
  return ZONE_BOUNDS[zone] ? ZONE_BOUNDS[zone][0] - ZONE_SET_TOLERANCE : null;
};

// Reps ridden at the planned target: [{ seconds, ratio }], one per rep. null without ride data.
export const repsAtTarget = (ride, ftp, planned, zone = null) => {
  const floor = planFloor(planned, zone);
  if (!ride?.intervalData || !(ftp > 0) || floor == null) return null;
  const reps = workReps(ride.intervalData, ftp, floor);
  const out = [];
  reps.forEach(({ count, seconds, ratio }) => { for (let i = 0; i < count; i++) out.push({ seconds, ratio }); });
  return out;
};

// Result worked out from the ride alone and the last clean total (seconds, or null if none yet).
// Returns null when there is nothing to judge (no plan or no ride data).
export const autoResult = (doneReps, planned, lastCleanSec) => {
  if (!planned || !doneReps) return null;
  const target = plannedSeconds(planned);
  const done = doneReps.reduce((s, r) => s + r.seconds, 0);
  // Half reps ("2.5x10"): the whole reps must each be full length and the total must reach the plan.
  const totalOk = done >= target - REP_LENGTH_TOLERANCE_SEC;
  const full = planned.minutes < SHORT_REP_MINUTES
    ? totalOk
    : totalOk && doneReps.filter(r => r.seconds >= planned.minutes * 60 - REP_LENGTH_TOLERANCE_SEC).length >= Math.floor(planned.reps);
  if (full) return 'clean';
  if (lastCleanSec == null || done >= lastCleanSec - REP_LENGTH_TOLERANCE_SEC) return 'faded';
  return 'bailed';
};

const rideZoneOf = (w) => (w.rideType === 'Outdoor' ? null : (w.zone || w.intervalData?.category || null));

// Every planned ride of one zone, oldest first, with its result and the clean total going in:
// [{ ride, planned, reps, doneSec, plannedSec, lastCleanSec, lastClean, result, auto, overridden }].
// `ftpFor(ride)` gives the FTP the ride is measured against. A Clean ride sets the clean total to
// its planned minutes.
export const resultHistory = (rides, zone, ftpFor) => {
  const out = [];
  let lastClean = null; // the entry of the last Clean ride
  [...rides]
    .filter(w => w.date && rideZoneOf(w) === zone)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.id ?? 0) - (b.id ?? 0))
    .forEach(ride => {
      const planned = plannedFor(ride);
      if (!planned) return;
      const reps = repsAtTarget(ride, ftpFor(ride), planned, zone);
      const lastCleanSec = lastClean ? lastClean.plannedSec : null;
      const auto = autoResult(reps, planned, lastCleanSec);
      const override = RESULTS.includes(ride.resultOverride) ? ride.resultOverride : null;
      const result = override || auto;
      const entry = {
        ride, planned, reps, zone,
        doneSec: reps ? reps.reduce((s, r) => s + r.seconds, 0) : null,
        plannedSec: plannedSeconds(planned),
        lastCleanSec, lastClean, result, auto, overridden: !!override && override !== auto,
      };
      out.push(entry);
      if (result === 'clean') lastClean = entry;
    });
  return out;
};

// Result of a ride not yet in `rides` (the Log Ride form), against the rides before its date.
export const resultForDraft = (rides, draft, ftpFor) => {
  const zone = rideZoneOf(draft);
  if (!zone) return null;
  const before = rides.filter(w => w.id !== draft.id && w.date && w.date <= draft.date);
  const entries = resultHistory([...before, { ...draft, id: Number.MAX_SAFE_INTEGER }], zone, ftpFor);
  const mine = entries[entries.length - 1];
  return mine && mine.ride.id === Number.MAX_SAFE_INTEGER ? mine : null;
};

// What `completed` (used by progression levels) should be for a result: only Bailed is not.
export const completedFromResult = (result, fallback = true) => (result ? result !== 'bailed' : fallback);

// Next planned total (minutes) after the latest entry, by the rule: clean adds, faded repeats,
// bailed drops from the last clean total. { minutes, split } where split is "3x9" when the minutes
// divide evenly over the same rep count. null without entries.
export const nextTotal = (entries) => {
  const last = entries[entries.length - 1];
  if (!last || !last.result) return null;
  const plannedMin = last.plannedSec / 60;
  let minutes;
  if (last.result === 'clean') minutes = plannedMin + NEXT_CLEAN_ADD_MIN;
  else if (last.result === 'faded') minutes = plannedMin;
  else minutes = Math.max(0, (last.lastCleanSec != null ? last.lastCleanSec / 60 : (last.doneSec || 0) / 60) - NEXT_BAILED_DROP_MIN);
  minutes = Math.round(minutes * 2) / 2;
  const reps = last.planned.reps;
  const per = minutes / reps;
  const split = minutes > 0 && Number.isInteger(per * 2) ? `${reps}x${per}` : null;
  return { minutes, split };
};
