import React, { createContext, useContext, useState, useEffect, useRef, useMemo } from 'react';
import GoogleDriveSync from '../google-drive-sync.js';
import { ZONES, DEFAULT_LEVELS } from '../lib/zones.js';
import { toLocalDateStr, parseDuration } from '../lib/dates.js';
import { parseFitFile, parseTcxFile, findMatchingRideForImport, rideNameFromFileName } from '../lib/rideFiles.js';
import { EFTP_PROMPT_KEY, buildEftpTimeline } from '../lib/eftp.js';
import { detectIntervals } from '../lib/intervals.js';
import {
  applyDecay, advanceLastWorked, calculateNewLevel, workoutLevelFromStructure, trickleFor,
  recalculateLevelsFromHistory, LEVEL_AT_REFERENCE,
} from '../lib/progression.js';
import { trainingResponse } from '../lib/response.js';
import { calculateTSS as tssFor, calculateIF as ifFor, calculateTrainingLoads, getTrainingStatus, estimateLthr, hrTss, dailyLoadSeries, rampRate as computeRampRate } from '../lib/load.js';
import { buildAnalysisText } from '../lib/summary.js';
import { cleanPlanned, RESULTS, resultForDraft, completedFromResult } from '../lib/plannedSet.js';
import { cleanFtpHistory, ftpOnDate, withFtpChange, rescoreRides } from '../lib/ftpHistory.js';
import { MAXHR_PROMPT_KEY, readDismissals, writeDismissal } from '../lib/alerts.js';
import { personalBests, records as computeRecords, observedMaxHr } from '../lib/records.js';

// All persisted app data and every action that changes it (V2 Phase 3).
//
// Moved out of the old single ProgressionTracker component. The load effect, save effect,
// markDataChanged() and the bodies of the data actions are the old code, moved verbatim.
// The only change is that actions no longer open modals or call alert()/confirm(): they
// return a result, and the screen that called them decides what to show (a Toast, a
// ConfirmSheet, a page).

export const STORAGE_KEY = 'cycling-progression-data-v2';
// V2 Phase 3: written to localStorage, Export files and the Drive backup. Files without it
// (every backup made before Phase 3) load exactly as before.
export const SCHEMA_VERSION = 2;
// V2 Phase 7 §7.4: device-local snapshot of { levels, lastWorkedDates } taken just before
// "Recalculate levels from my rides" is applied, for its Undo link. Removed when the next ride
// is logged (Undo is no longer offered), on Undo, on reset and on restore.
export const RECALC_UNDO_KEY = 'levels-before-recalc';
const readRecalcSnapshot = () => {
  try {
    const raw = localStorage.getItem(RECALC_UNDO_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
};
const clearRecalcSnapshot = () => {
  try { localStorage.removeItem(RECALC_UNDO_KEY); } catch { /* storage unavailable */ }
};
// Session 27: device-local snapshot of every ride's { tss, intensityFactor } taken just before
// "Re-score my rides" is applied, for its Undo link. Removed on Undo and on restore.
export const RESCORE_UNDO_KEY = 'scores-before-rescore';
const readRescoreSnapshot = () => {
  try {
    const raw = localStorage.getItem(RESCORE_UNDO_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
};
const clearRescoreSnapshot = () => {
  try { localStorage.removeItem(RESCORE_UNDO_KEY); } catch { /* storage unavailable */ }
};
const FTP = 235;

// V2 Phase 4: no invented defaults for a fresh manual entry — duration, NP and zone start
// empty/unset, and the Log Ride sheet's Save button stays disabled until they're filled in.
// A file import overwrites duration/normalizedPower from the file, and pre-selects a zone
// for indoor rides when interval detection found one (unchanged from Phase 2/3).
export const getDefaultFormData = () => {
  return {
    name: '',
    date: toLocalDateStr(new Date()),
    zone: null,
    // V2 Phase 7: the Log Ride "Workout level" (1–10). null = not set (the stepper shows
    // LEVEL_AT_REFERENCE). workoutLevelSource 'manual' means the user set or overrode it; null
    // lets a file import's calculated level apply.
    workoutLevel: null,
    workoutLevelSource: null,
    // Session 29: no rating until the rider taps one (null = not rated), so a forgotten rating
    // isn't saved as a 5.
    rpe: null,
    completed: true,
    // Session 32: planned main set { reps, minutes, pct } (null = read from the name) and a manual
    // Clean / Faded / Bailed result (null = worked out). `completed` follows the result on save.
    planned: null,
    resultOverride: null,
    duration: '',
    normalizedPower: '',
    rideType: 'Indoor',
    distance: 0,
    elevation: 0,
    notes: '',
    // V2 Phase 5: full-resolution bests/HR stats/true avg power, carried through from an
    // imported file (see rideFiles.js toOneHzSeries()). null for a manual entry.
    bests: null,
    hrStats: null,
    avgPower: null,
  };
};

const AppDataContext = createContext(null);

export function useAppData() {
  const value = useContext(AppDataContext);
  if (!value) throw new Error('useAppData() must be used inside <AppDataProvider>');
  return value;
}

// A key that changes when the calendar day changes (checked when the app comes back to the
// foreground), so derived values that depend on "today" don't go stale overnight.
const useTodayKey = () => {
  const [key, setKey] = useState(() => toLocalDateStr(new Date()));
  useEffect(() => {
    const check = () => setKey(toLocalDateStr(new Date()));
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
    };
  }, []);
  return key;
};

export function AppDataProvider({ children }) {
  // ---------------- persisted state ----------------
  const [levels, setLevels] = useState(DEFAULT_LEVELS);
  const [displayLevels, setDisplayLevels] = useState(DEFAULT_LEVELS);
  const [history, setHistory] = useState([]);
  const [lastLoggedWorkout, setLastLoggedWorkout] = useState(null);
  const [recentChanges, setRecentChanges] = useState({});
  const [animatingZone, setAnimatingZone] = useState(null);
  // lastWorkedDates: { zoneId: 'YYYY-MM-DD' } — tracks when each zone was last directly trained
  const [lastWorkedDates, setLastWorkedDates] = useState({});
  const animationRef = useRef(null);
  const isInitialMount = useRef(true);

  // Power curve data (pass-through from old intervals.icu imports; read by Power Skills)
  const [powerCurveData, setPowerCurveData] = useState(null);

  const [currentFTP, setCurrentFTP] = useState(FTP);
  // Session 27: [{ date, ftp }] oldest first — the FTP that applied from each date. Empty means no
  // history recorded: every ride is measured against currentFTP, as before. When it has entries,
  // currentFTP is always the FTP of the latest entry.
  const [ftpHistory, setFtpHistory] = useState([]);
  const [intervalsFTP, setIntervalsFTP] = useState(null); // pass-through from old intervals.icu imports

  // Google Drive sync state
  const [isDriveSyncing, setIsDriveSyncing] = useState(false);
  const [driveSyncStatus, setDriveSyncStatus] = useState(null);
  const [exportedAt, setExportedAt] = useState(null);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);

  // Event/Goal management
  const [event, setEvent] = useState({
    name: 'Gran Fondo Utah',
    date: '2026-06-13',
    distance: 100, // miles
    targetCTL: 85,
  });

  // User profile
  const [userProfile, setUserProfile] = useState({
    maxHR: null,
    restingHR: null,
    lthr: null, // Threshold HR (bpm), optional — V2 Phase 4, used by Phase 5's heart-rate TSS
    weight: null, // lb
    age: null,
    sex: 'male', // 'male' or 'female'
  });

  // V2 Phase 4: true once a data change hasn't been auto-synced yet (no valid Google token at
  // the time the 3s debounce fired). Shown as a badge on the Settings tab.
  const [hasUnsyncedChanges, setHasUnsyncedChanges] = useState(false);
  const autoSyncTimer = useRef(null);

  // VO2max estimates storage (pass-through from old intervals.icu imports)
  const [vo2maxEstimates, setVo2maxEstimates] = useState([]);

  // ---------------- Log Ride form + edit state ----------------
  const [formData, setFormData] = useState(getDefaultFormData());
  // State for editing rides
  const [editingRide, setEditingRide] = useState(null);
  // Interval tracking state (see INTERVAL_TRACKING_PLAN.md)
  const [pendingFitDetail, setPendingFitDetail] = useState(null); // { stream, detection } from FIT import, awaiting save
  // V2 Phase 7: whether Settings offers "Undo recalculation" (a snapshot is stored on this device)
  const [recalcUndoAvailable, setRecalcUndoAvailable] = useState(() => !!readRecalcSnapshot());
  // Session 27: whether Settings offers "Undo re-score" (a snapshot is stored on this device)
  const [rescoreUndoAvailable, setRescoreUndoAvailable] = useState(() => !!readRescoreSnapshot());

  // ---------------- derived ----------------
  const todayKey = useTodayKey();

  // Effective levels = base levels with decay applied (for display and new workout calculations)
  const effectiveLevels = useMemo(() => applyDecay(levels, lastWorkedDates), [levels, lastWorkedDates, todayKey]);

  // eFTP estimated from FIT power streams (see EFTP_ESTIMATE_PLAN.md).
  const eftpTimeline = useMemo(() => buildEftpTimeline(history, new Date()), [history, todayKey]);
  const currentEftp = eftpTimeline.current; // { value, peakRideName, peakRideDate } | null

  const loads = useMemo(() => calculateTrainingLoads(history), [history, todayKey]);
  const trainingStatus = useMemo(
    () => getTrainingStatus(loads.statusCtl ?? loads.ctl, loads.statusAtl ?? loads.atl, loads.statusTsb ?? loads.tsb, loads.ctl14dAgo),
    [loads]
  );
  // Session 36: how the rider is coping with the load (RPE, efficiency, HR drift).
  const trainingResponseInfo = useMemo(
    () => trainingResponse(history, trainingStatus.label, new Date()),
    [history, trainingStatus.label, todayKey]
  );

  // V2 Phase 6: shared inputs for the Progress tab's charts and alerts, memoised so the
  // tab switch stays fast (§6.4 — under 300ms with 158 seeded rides) even though several of
  // these walk the whole history. Keyed on history and currentFTP per the plan, even where a
  // given value (e.g. dailyLoadSeries) doesn't itself depend on FTP.
  const fitnessSeries = useMemo(() => dailyLoadSeries(history, new Date()), [history, currentFTP, todayKey]);
  const rampRate = useMemo(() => computeRampRate(fitnessSeries), [fitnessSeries]);
  const bestCurves = useMemo(() => personalBests(history, new Date()), [history, currentFTP, todayKey]);
  const rideRecords = useMemo(() => computeRecords(history, new Date()), [history, currentFTP, todayKey]);
  const maxHrObserved = useMemo(() => observedMaxHr(history), [history, currentFTP]);

  // ---------------- load / save ----------------
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        const loadedLevels = parsed.levels || DEFAULT_LEVELS;
        setLevels(loadedLevels);
        setDisplayLevels(loadedLevels);
        // v2 Phase 2 migration: outdoor rides were sometimes saved with a detected zone
        // category leaking into intervalData (e.g. filed as VO2max). Outdoor rides don't
        // belong to a training zone (D5), so clear it once, here, on load.
        const loadedHistory = (parsed.history || []).map(w =>
          (w.rideType === 'Outdoor' && w.intervalData && w.intervalData.category != null)
            ? { ...w, intervalData: { ...w.intervalData, category: null } }
            : w
        );
        setHistory(loadedHistory);

        // Load FTP
        if (parsed.ftp) {
          setCurrentFTP(parsed.ftp);
        }
        if (parsed.intervalsFTP) {
          setIntervalsFTP(parsed.intervalsFTP);
        }
        if (parsed.ftpHistory) {
          setFtpHistory(cleanFtpHistory(parsed.ftpHistory));
        }

        // Load event if available
        if (parsed.event) {
          setEvent(parsed.event);
        }

        // Load user profile if available
        if (parsed.userProfile) {
          setUserProfile(parsed.userProfile);
        }

        // Load VO2max estimates if available
        if (parsed.vo2maxEstimates) {
          setVo2maxEstimates(parsed.vo2maxEstimates);
        }

        // Load power curve data if available
        if (parsed.powerCurveData) {
          setPowerCurveData(parsed.powerCurveData);
        }

        // Load sync timestamps if available
        if (parsed.exportedAt) {
          setExportedAt(parsed.exportedAt);
        }
        if (parsed.lastSyncedAt) {
          setLastSyncedAt(parsed.lastSyncedAt);
        }

        // Load lastWorkedDates for decay tracking
        if (parsed.lastWorkedDates) {
          setLastWorkedDates(parsed.lastWorkedDates);
        }

        // Calculate recent changes from history
        if (parsed.history && parsed.history.length > 0) {
          const changes = {};
          ZONES.forEach(zone => {
            const lastWorkout = parsed.history.find(w => w.zone === zone.id);
            if (lastWorkout && lastWorkout.change !== 0) {
              changes[zone.id] = {
                change: lastWorkout.change,
                date: lastWorkout.date,
              };
            }
          });
          setRecentChanges(changes);
        }

        // v2: remove saved intervals.icu credentials (feature removed)
        try {
          localStorage.removeItem('intervals-icu-config');
        } catch (e) {
          // ignore
        }
      }
    } catch (e) {
      console.error('Failed to load saved data from localStorage:', e);
    }
  }, []);

  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        levels,
        history,
        ftp: currentFTP,
        ftpHistory,
        intervalsFTP,
        event,
        userProfile,
        vo2maxEstimates,
        powerCurveData,
        exportedAt,
        lastSyncedAt,
        lastWorkedDates,
      }));
    } catch (e) {
      console.error('Failed to save data to localStorage:', e);
      // Must stay a plain alert (V2 plan §4.6): it fires when the UI may be broken.
      alert('⚠️ Could not save your data — browser storage may be full. Please export a backup (Export Data) soon so nothing is lost.');
    }
  }, [levels, history, currentFTP, ftpHistory, intervalsFTP, event, userProfile, vo2maxEstimates, powerCurveData, exportedAt, lastSyncedAt, lastWorkedDates]);

  // ---------------- Google Drive auto-sync (V2 Phase 4, D3) ----------------
  // After any data change, wait 3s so a burst of edits (e.g. typing in a form, or an import
  // followed by a save) triggers one sync, not one per change. Then, only if a Google
  // sign-in is still valid, push silently — this never opens a sign-in popup on its own.
  // Without a valid token, mark the change as unsynced; the Settings tab shows a badge and
  // its Sync button (a user tap) can start a new sign-in.
  // "Unsynced" is derived from the data, not from effect runs: every data action calls
  // markDataChanged() (bumps exportedAt), and every successful sync records lastSyncedAt. So
  // simply opening the app (which loads state) never looks like an unsynced change, while
  // edits made last time without a valid sign-in still show the badge after a reload.
  // Gated on lastSyncedAt: someone who has never connected Google Drive has no "unsynced"
  // changes to report — the badge would otherwise show permanently for anyone not using
  // cloud sync at all.
  useEffect(() => {
    clearTimeout(autoSyncTimer.current);
    const dirty = !!lastSyncedAt && !!exportedAt && exportedAt > lastSyncedAt;
    if (!dirty) {
      setHasUnsyncedChanges(false);
      return undefined;
    }
    autoSyncTimer.current = setTimeout(() => {
      if (GoogleDriveSync.hasValidToken()) {
        // handleDriveSync() itself calls GoogleDriveSync.sync(), which calls authenticate()
        // internally — but since we've just confirmed a valid token is present, that call
        // resolves immediately from the cached token and never opens a popup.
        handleDriveSync().then((result) => {
          if (result?.status === 'error') setHasUnsyncedChanges(true);
        });
      } else {
        setHasUnsyncedChanges(true);
      }
    }, 3000);
    return () => clearTimeout(autoSyncTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exportedAt, lastSyncedAt]);

  // ---------------- eFTP alert (replaces the old window.confirm prompt) ----------------
  // The highest eFTP value the user has already answered (device-local). The Today tab shows
  // the "raise your FTP?" alert only for a higher estimate; the value is stored when the
  // alert is dismissed or accepted, not when it's shown.
  const [eftpPromptedValue, setEftpPromptedValue] = useState(() => {
    try { return parseInt(localStorage.getItem(EFTP_PROMPT_KEY), 10) || 0; } catch { return 0; }
  });

  const resolveEftpAlert = (value) => {
    setEftpPromptedValue(value);
    try { localStorage.setItem(EFTP_PROMPT_KEY, String(value)); } catch { /* ignore */ }
  };

  // V2 Phase 6 §6.2: the highest observed max HR the user has already answered — same
  // device-local pattern as eFTP above.
  const [maxhrPromptedValue, setMaxhrPromptedValue] = useState(() => {
    try { return parseInt(localStorage.getItem(MAXHR_PROMPT_KEY), 10) || 0; } catch { return 0; }
  });
  const resolveMaxHrAlert = (value) => {
    setMaxhrPromptedValue(value);
    try { localStorage.setItem(MAXHR_PROMPT_KEY, String(value)); } catch { /* ignore */ }
  };

  // V2 Phase 6 §6.2: one device-local JSON map for the newer alerts' dismiss state (new
  // best per ride id, ramp rate's 7-day snooze, feels-harder's "until a new ride" marker).
  const [alertDismissals, setAlertDismissals] = useState(() => readDismissals());
  const dismissAlert = (key, value = true) => {
    setAlertDismissals(writeDismissal(key, value));
  };

  // Mark data as changed (updates exportedAt timestamp for sync conflict resolution)
  const markDataChanged = () => {
    setExportedAt(new Date().toISOString());
  };

  const animateLevel = (zone, fromLevel, toLevel, duration = 800) => {
    setAnimatingZone(zone);
    const startTime = performance.now();

    const animate = (currentTime) => {
      const elapsed = currentTime - startTime;
      const progress = Math.min(elapsed / duration, 1);

      // Easing function (ease-out cubic)
      const eased = 1 - Math.pow(1 - progress, 3);

      const currentLevel = fromLevel + (toLevel - fromLevel) * eased;

      setDisplayLevels(prev => ({
        ...prev,
        [zone]: currentLevel,
      }));

      if (progress < 1) {
        animationRef.current = requestAnimationFrame(animate);
      } else {
        setAnimatingZone(null);
      }
    };

    animationRef.current = requestAnimationFrame(animate);
  };

  // Session 27: the FTP in effect on a date (today's FTP when no history is recorded or no date given).
  const ftpOn = (date) => ftpOnDate(ftpHistory, date, currentFTP);

  // TSS / IF of a ride on `date` (optional: omitted = today's FTP).
  const calculateTSS = (normalizedPower, durationMinutes, date) => tssFor(normalizedPower, durationMinutes, ftpOn(date));
  const calculateIF = (normalizedPower, date) => ifFor(normalizedPower, ftpOn(date));

  // V2 Phase 5 §5.2: a ride imported from a file with heart rate but no power gets
  // heart-rate-based TSS instead of the usual power-based TSS. Manual entry is unchanged
  // (power only, per §5.2). `isHrOnly` is true only for the file-import path, using
  // pendingFitDetail (the just-imported stream), not a previously-saved ride's own tssSource
  // — editing an already-saved HR-only ride without re-importing keeps its stored tss/source.
  const computeRideMetrics = (duration, normalizedPower, hrStats, date) => {
    const isHrOnly = !!pendingFitDetail && pendingFitDetail.stream && pendingFitDetail.stream.power == null;
    if (isHrOnly) {
      const lthr = estimateLthr(userProfile);
      const tss = hrTss(duration, hrStats?.avg ?? null, userProfile.restingHR, lthr);
      return { normalizedPower: null, tss, intensityFactor: null, tssSource: 'hr' };
    }
    return {
      normalizedPower,
      tss: calculateTSS(normalizedPower, duration, date),
      intensityFactor: calculateIF(normalizedPower, date),
      tssSource: undefined, // absent means 'power' (§0.5)
    };
  };

  // ---------------- rides ----------------

  // V2 Phase 7: the level the model calculates for the ride in the Log Ride form, or null.
  // For a ride with a file behind it (a fresh import, or an edited ride that has interval data
  // or a stream), and for any Endurance ride with a duration and NP: endurance is scored from
  // duration at IF, so a manual 1 h Z2 ride earns the same as the imported one would. Other
  // manual entries use the Workout level stepper instead.
  const formStructureLevel = (form = formData) => {
    const zone = form.zone;
    if (form.rideType === 'Outdoor' || !zone || zone === 'recovery' || !currentFTP) return null;
    const oldRide = editingRide ? history.find(w => w.id === editingRide) : null;
    const hasFile = !!pendingFitDetail || !!(oldRide && (oldRide.stream || oldRide.intervalData));
    const np = Number(form.normalizedPower) || 0;
    if (!hasFile && !(zone === 'endurance' && np > 0 && parseDuration(form.duration) > 0)) return null;
    const rideFtp = ftpOn(form.date);
    return workoutLevelFromStructure({
      rideType: form.rideType,
      zone,
      duration: parseDuration(form.duration),
      normalizedPower: np,
      intensityFactor: np > 0 ? np / rideFtp : null,
      intervalData: pendingFitDetail ? pendingFitDetail.detection : oldRide?.intervalData,
    }, rideFtp);
  };

  // { workoutLevel, workoutLevelSource } to use for the form's ride in `zone`: the user's own
  // level if they set/overrode it, else the calculated one, else the stepper's value (default
  // LEVEL_AT_REFERENCE) as a manual level.
  const resolveWorkoutLevel = (zone) => {
    const manual = Number(formData.workoutLevel);
    if (formData.workoutLevelSource === 'manual' && Number.isFinite(manual) && formData.workoutLevel != null) {
      return { workoutLevel: manual, workoutLevelSource: 'manual' };
    }
    const structure = formStructureLevel({ ...formData, zone });
    if (structure != null) return { workoutLevel: structure, workoutLevelSource: 'structure' };
    return {
      workoutLevel: formData.workoutLevel != null && Number.isFinite(manual) ? manual : LEVEL_AT_REFERENCE,
      workoutLevelSource: 'manual',
    };
  };

  // Save the Log Ride form as a new ride, or as the edit of `editingRide`.
  // Logic moved verbatim from handleLogWorkout(). Returns { kind: 'new' | 'edit', entry }.
  const handleLogWorkout = () => {
    const isOutdoor = formData.rideType === 'Outdoor';
    const zone = isOutdoor ? null : formData.zone;
    // Session 32: `completed` (used by progression levels) follows the ride's result; only a
    // Bailed ride counts as not completed. Without a plan, the saved flag stays as it was.
    const planned = isOutdoor ? null : cleanPlanned(formData.planned);
    const resultOverride = isOutdoor || !RESULTS.includes(formData.resultOverride) ? null : formData.resultOverride;
    const draftResult = isOutdoor ? null : resultForDraft(history, {
      ...(editingRide ? history.find(w => w.id === editingRide) : {}),
      ...formData, planned, resultOverride, zone,
      id: editingRide ?? undefined,
      intervalData: pendingFitDetail?.detection ?? (editingRide ? history.find(w => w.id === editingRide)?.intervalData : null),
    }, (w) => ftpOnDate(ftpHistory, w.date, currentFTP));
    const completed = isOutdoor ? true : completedFromResult(draftResult?.result ?? resultOverride, formData.completed !== false);
    const distance = isOutdoor ? formData.distance : 0;
    const elevation = isOutdoor ? formData.elevation : 0;
    const duration = parseDuration(formData.duration);
    // V2 Phase 4: normalizedPower can be a string while the user is typing in a manual-entry
    // field with no invented default; coerce once here for TSS/IF and the saved value.
    const rawNormalizedPower = Number(formData.normalizedPower) || 0;
    // V2 Phase 5: HR-only imports get heart-rate TSS instead, and no NP/IF (§5.2).
    const { normalizedPower, tss, intensityFactor, tssSource } = computeRideMetrics(duration, rawNormalizedPower, formData.hrStats, formData.date);
    // V2 Phase 4: "Name" defaults to "Indoor ride" / "Outdoor ride" when left blank.
    const name = formData.name || (isOutdoor ? 'Outdoor ride' : 'Indoor ride');

    if (editingRide) {
      // Editing existing workout
      const oldWorkout = history.find(w => w.id === editingRide);
      const wasUnclassified = oldWorkout.zone === null || oldWorkout.source === 'imported';
      const isNowClassified = zone !== null && zone !== 'recovery';

      // If user is classifying an imported ride (or re-classifying), calculate progression
      let previousLevel = oldWorkout.previousLevel;
      let newLevel = oldWorkout.newLevel;
      let change = oldWorkout.change;
      // V2 Phase 7: a ride's workout level is only (re)written when its progression is
      // recalculated below; otherwise the stored values (or their absence = 'legacy') stay.
      let workoutLevel = oldWorkout.workoutLevel;
      let workoutLevelSource = oldWorkout.workoutLevelSource;
      const recalculates = isNowClassified && (wasUnclassified || zone !== oldWorkout.zone) && !isOutdoor;

      if (recalculates) {
        // Recalculate progression for the newly assigned zone using effective (decayed) level
        ({ workoutLevel, workoutLevelSource } = resolveWorkoutLevel(zone));
        previousLevel = effectiveLevels[zone];
        newLevel = calculateNewLevel(previousLevel, workoutLevel, formData.rpe, completed, zone, duration);
        change = newLevel - previousLevel;
      }

      const entry = {
        ...oldWorkout, // Preserve any extra fields like intervalsId
        ...formData,
        zone,
        completed,
        planned,
        resultOverride,
        distance,
        elevation,
        duration,
        normalizedPower,
        name,
        id: editingRide,
        previousLevel,
        newLevel,
        change,
        workoutLevel,
        workoutLevelSource,
        tss,
        tssSource,
        intensityFactor,
        source: 'manual', // Editing always marks as manually classified
        ...(pendingFitDetail ? {
          stream: pendingFitDetail.stream,
          intervalData: pendingFitDetail.detection
            ? { ...pendingFitDetail.detection, source: 'auto',
                category: isOutdoor ? null : (zone && zone !== 'recovery') ? zone : pendingFitDetail.detection.category }
            : null,
        } : {}),
      };

      // Update history with edited entry
      setHistory(history.map(w => w.id === editingRide ? entry : w));
      markDataChanged();
      setPendingFitDetail(null);

      // Update progression levels if zone was assigned/changed
      if (recalculates) {
        setLevels(prev => ({ ...prev, [zone]: newLevel }));
        setDisplayLevels(prev => ({ ...prev, [zone]: newLevel }));
        setRecentChanges(prev => ({
          ...prev,
          [zone]: { change, date: formData.date },
        }));
        // Update lastWorkedDates when zone is assigned/changed via edit (never backwards: an old
        // imported ride must not rewind the decay clock — V2 Phase 7 fix)
        setLastWorkedDates(prev => advanceLastWorked(prev, zone, formData.date));
      }

      // Reset form
      setFormData(getDefaultFormData());
      setEditingRide(null);
      return { kind: 'edit', entry };
    } else {
      // Creating new workout
      // Recovery zone and outdoor rides do not affect progression levels
      const affectsProgression = zone !== null && zone !== 'recovery';
      // V2 Phase 7: the workout level comes from the ride's structure (file import) or the
      // Log Ride stepper (manual entry / override).
      const { workoutLevel, workoutLevelSource } = affectsProgression
        ? resolveWorkoutLevel(zone)
        : { workoutLevel: null, workoutLevelSource: undefined };
      // Use effectiveLevels (decay-adjusted) as the starting point for progression
      const currentLevel = affectsProgression ? effectiveLevels[zone] : null;
      const newLevel = affectsProgression
        ? calculateNewLevel(currentLevel, workoutLevel, formData.rpe, completed, zone, duration)
        : null;
      const primaryChange = affectsProgression ? newLevel - currentLevel : 0;

      // Trickle to adjacent zones (only when the primary change is positive, and not to a
      // neighbour already at or above the primary zone's new level)
      const trickleEffects = affectsProgression ? trickleFor(zone, primaryChange, newLevel, effectiveLevels) : [];

      const entry = {
        ...formData,
        zone,
        completed,
        planned,
        resultOverride,
        distance,
        elevation,
        duration,
        normalizedPower,
        name,
        id: Date.now(),
        previousLevel: currentLevel,
        newLevel: newLevel,
        change: primaryChange,
        workoutLevel,
        workoutLevelSource,
        tss,
        tssSource,
        intensityFactor,
        source: 'manual',
        trickleEffects, // Stored for post-log summary display
        ...(pendingFitDetail ? {
          stream: pendingFitDetail.stream,
          intervalData: pendingFitDetail.detection
            ? { ...pendingFitDetail.detection, source: 'auto',
                category: isOutdoor ? null : (zone && zone !== 'recovery') ? zone : pendingFitDetail.detection.category }
            : null,
        } : {}),
      };

      // Apply all level updates (primary + trickle) in a single setLevels call
      const updatedLevels = { ...levels };
      if (affectsProgression) {
        updatedLevels[zone] = newLevel;
      }
      trickleEffects.forEach(({ zone: adjZone, amount }) => {
        updatedLevels[adjZone] = Math.min(10, levels[adjZone] + amount);
      });

      // Update recent changes — primary zone + trickled zones
      if (affectsProgression) {
        const changesUpdate = {
          [zone]: { change: primaryChange, date: formData.date },
        };
        trickleEffects.forEach(({ zone: adjZone, amount }) => {
          changesUpdate[adjZone] = { change: amount, date: formData.date, trickle: true };
        });
        setRecentChanges(prev => ({ ...prev, ...changesUpdate }));
      }

      // Update lastWorkedDates for the primary zone only (trickle doesn't reset decay clock)
      if (affectsProgression) {
        setLastWorkedDates(prev => advanceLastWorked(prev, zone, formData.date));
      }

      // Set last logged workout for summary sheet
      setLastLoggedWorkout(entry);

      // A new ride ends the "Undo recalculation" window (V2 Phase 7 §7.4)
      if (recalcUndoAvailable) {
        clearRecalcSnapshot();
        setRecalcUndoAvailable(false);
      }

      // Update history and levels
      setHistory([entry, ...history]);
      setLevels(updatedLevels);
      markDataChanged();
      setPendingFitDetail(null);

      // Reset form
      setFormData(getDefaultFormData());
      setEditingRide(null);
      return { kind: 'new', entry };
    }
  };

  // Called when the post-log summary closes: animates the level bar (only for rides with progression).
  const closePostLogSummary = () => {
    if (lastLoggedWorkout && lastLoggedWorkout.previousLevel != null && lastLoggedWorkout.newLevel != null) {
      setTimeout(() => {
        animateLevel(
          lastLoggedWorkout.zone,
          lastLoggedWorkout.previousLevel,
          lastLoggedWorkout.newLevel
        );
      }, 100);
    }
  };

  // Fill the form from an existing ride and enter edit mode. Returns false if the ride is gone.
  const handleEditRide = (workoutId) => {
    const workout = history.find(w => w.id === workoutId);
    if (!workout) return false;

    // Populate form with workout data
    // For imported (unclassified) rides, default zone to 'endurance' so the user can select
    const editZone = workout.zone || 'endurance';
    setFormData({
      name: workout.name || workout.notes || '',
      date: workout.date,
      zone: editZone,
      // V2 Phase 7: legacy rides stored an RPE-like constant here; only a real level pre-fills.
      workoutLevel: workout.workoutLevelSource ? workout.workoutLevel : null,
      workoutLevelSource: workout.workoutLevelSource === 'manual' ? 'manual' : null,
      rpe: workout.rpe ?? null,
      completed: workout.completed !== false,
      planned: workout.planned || null,
      resultOverride: workout.resultOverride || null,
      duration: workout.duration,
      normalizedPower: workout.normalizedPower,
      rideType: workout.rideType || 'Indoor',
      distance: workout.distance || 0,
      elevation: workout.elevation || 0,
      notes: workout.notes || '',
    });

    setEditingRide(workoutId);
    setPendingFitDetail(null);
    return true;
  };

  // Every way of closing the Log Ride sheet without saving. Same rules as before: cancelling
  // an edit resets the form; closing a new ride keeps what was typed but always discards a
  // pending FIT stream/detection so it can't leak into a later, unrelated manual save.
  const closeRideForm = () => {
    if (editingRide) {
      setEditingRide(null);
      setFormData(getDefaultFormData());
    }
    setPendingFitDetail(null);
  };

  // Delete a ride (the caller confirms first). Returns true if it was deleted.
  const handleDeleteWorkout = (workoutId) => {
    const workout = history.find(w => w.id === workoutId);
    if (!workout) return false;
    setHistory(history.filter(w => w.id !== workoutId));
    markDataChanged();
    return true;
  };

  // Read a .FIT or .TCX file. Resolves { parsed, detection, existingMatch }: the Log Ride
  // sheet decides whether to offer attaching it to `existingMatch` (same day, similar
  // duration — see findMatchingRideForImport) or to pre-fill the form (applyRideImport).
  const importRideFile = (file) => new Promise((resolve, reject) => {
    const isTcx = file.name.toLowerCase().endsWith('.tcx');
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const parsed = isTcx ? parseTcxFile(e.target.result) : await parseFitFile(e.target.result);
        // Session 33: TrainerDay's workout name is only in the file name.
        parsed.fileRideName = rideNameFromFileName(file.name);
        const existingMatch = findMatchingRideForImport(history, parsed);
        const detection = currentFTP
          ? detectIntervals(parsed.stream, ftpOn(parsed.date), parsed.laps, { indoor: parsed.rideType !== 'Outdoor' })
          : null;
        resolve({ parsed, detection, existingMatch });
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = () => reject(new Error('Could not read this ride file.'));
    if (isTcx) reader.readAsText(file); else reader.readAsArrayBuffer(file);
  });

  // Pre-fills Log Ride form fields from a parsed file. Does not touch Ride Name or RPE — the
  // user still classifies and confirms those before saving.
  const applyRideImport = ({ parsed, detection }) => {
    const { fileRideName, ...fields } = parsed;
    setFormData(prev => ({
      ...prev,
      ...fields,
      // Session 33: the workout name from the file name, unless a name was already typed.
      name: prev.name || fileRideName || '',
      workoutLevel: null,
      workoutLevelSource: null,
      // A new file is a new ride: a rating tapped earlier on an abandoned form must not carry over.
      rpe: null,
      // Only pre-select a zone for indoor rides; outdoor rides are never filed under one (D5).
      ...(detection && parsed.rideType !== 'Outdoor' ? { zone: detection.category } : {}),
    }));
    setPendingFitDetail({ stream: parsed.stream, detection });
  };

  // FIT backfill: attach a parsed file's stream + detected intervals to an existing ride.
  // TSS, zone and progression fields are untouched. V2 Phase 5: also saves the file's
  // full-resolution bests/hrStats/avgPower onto the ride (§5.1), same as a fresh import.
  // Returns { rideId, detection }.
  const attachRideFile = (existing, { parsed, detection }) => {
    // Session 33: a ride still on its default name takes the workout name from the file.
    const genericName = !existing.name || /^(indoor|outdoor) ride$/i.test(existing.name);
    setHistory(prev => prev.map(w => w.id === existing.id ? {
      ...w,
      ...(genericName && parsed.fileRideName ? { name: parsed.fileRideName } : {}),
      stream: parsed.stream,
      bests: parsed.bests,
      hrStats: parsed.hrStats,
      avgPower: parsed.avgPower,
      intervalData: detection
        ? { ...detection, source: 'auto', category: existing.rideType === 'Outdoor' ? null : detection.category }
        : null,
    } : w));
    markDataChanged();
    setPendingFitDetail(null);
    return { rideId: existing.id, detection };
  };

  // Re-run interval detection against a ride's already-saved power stream. Rides imported
  // under older/stricter detection rules can pick up improvements without re-importing the
  // FIT file. Lap data isn't stored per ride, so this uses step detection only — usually
  // identical, occasionally a little less precise on interval boundaries.
  const redetectForRide = (ride) => {
    if (!ride || !ride.stream || !currentFTP) return null;
    const detection = detectIntervals(ride.stream, ftpOn(ride.date), null, { indoor: ride.rideType !== 'Outdoor' });
    if (!detection) return null;
    return {
      ...detection,
      source: 'auto',
      // Same rule as the FIT import path: a zone the user picked wins over the detected one.
      // Outdoor rides are never filed under a zone (D5).
      category: ride.rideType === 'Outdoor' ? null : (ride.zone && ride.zone !== 'recovery') ? ride.zone : detection.category,
    };
  };

  // Returns { ok, message } for a toast.
  // Session 29: set or clear (null) a ride's RPE from its Ride page. Progression levels are not
  // re-run; Settings > recalculate levels uses the stored value.
  const handleRateRide = (rideId, rpe) => {
    setHistory(prev => prev.map(w => w.id === rideId ? { ...w, rpe } : w));
    markDataChanged();
  };

  const handleRedetectRide = (rideId) => {
    const ride = history.find(w => w.id === rideId);
    if (!ride || !ride.stream) return { ok: false, message: 'This ride has no saved power data.' };
    if (!currentFTP) {
      return { ok: false, message: 'Set your FTP in Settings before detecting intervals.' };
    }
    const intervalData = redetectForRide(ride);
    if (!intervalData) {
      return {
        ok: false,
        message: ride.intervalData
          ? 'No intervals found this time — the existing interval data was kept.'
          : 'No structured intervals found in this ride.',
      };
    }
    setHistory(prev => prev.map(w => w.id === rideId ? { ...w, intervalData } : w));
    markDataChanged();
    return { ok: true, message: `✓ Detected: ${intervalData.label}` };
  };

  // Rides the bulk re-scan would touch (the caller confirms with this count first).
  const redetectCandidates = () => history.filter(w => w.stream && w.intervalData?.source !== 'manual');

  // Bulk version: re-scan every ride that has a saved power stream. Rides whose interval
  // data was set manually are left alone. Returns { ok, message }.
  const handleRedetectAll = () => {
    if (!currentFTP) {
      return { ok: false, message: 'Set your FTP in Settings before detecting intervals.' };
    }
    const candidates = redetectCandidates();
    if (candidates.length === 0) {
      return { ok: false, message: 'No rides with saved power data yet. Import a FIT or TCX file from Log Ride first.' };
    }

    let found = 0;
    let changed = 0;
    const updated = history.map(w => {
      if (!w.stream || w.intervalData?.source === 'manual') return w;
      const intervalData = redetectForRide(w);
      if (!intervalData) return w;
      found++;
      if (w.intervalData?.label !== intervalData.label || w.intervalData?.category !== intervalData.category) changed++;
      return { ...w, intervalData };
    });

    setHistory(updated);
    markDataChanged();
    return {
      ok: true,
      message: `✓ Scanned ${candidates.length} ride${candidates.length === 1 ? '' : 's'}: ` +
        `intervals found in ${found}, ${changed} updated.`,
    };
  };

  // ---------------- event / profile / levels ----------------
  const handleSaveEvent = (eventFormData) => {
    setEvent(eventFormData);
    markDataChanged();
  };

  // The caller confirms first.
  const handleDeleteEvent = () => {
    setEvent({
      name: '',
      date: '',
      distance: 0,
      targetCTL: 0,
    });
    markDataChanged();
  };

  // Save the Settings → Profile form. The caller validates the FTP (100–500) and asks
  // whether to reset levels when it changed.
  // Session 27: `effectiveFrom` ('YYYY-MM-DD', optional) is the day a changed FTP took effect. It is
  // kept between the latest recorded change and today, and the change is added to the FTP history
  // (the first change also records the FTP you had before it, from the beginning).
  const saveProfile = ({ ftp, profile, resetLevels, effectiveFrom }) => {
    if (resetLevels) {
      const resetLevelsObj = { ...DEFAULT_LEVELS };
      setLevels(resetLevelsObj);
      setDisplayLevels(resetLevelsObj);
      setLastWorkedDates({});
    }
    if (profile) setUserProfile(profile);
    if (ftp !== currentFTP) {
      const today = toLocalDateStr(new Date());
      const latest = ftpHistory.length > 0 ? ftpHistory[ftpHistory.length - 1].date : null;
      let date = effectiveFrom && effectiveFrom < today ? effectiveFrom : today;
      if (latest && date < latest) date = latest;
      setFtpHistory(withFtpChange(ftpHistory, { date, ftp, previousFtp: currentFTP }));
    }
    setCurrentFTP(ftp);
    markDataChanged();
  };

  // Session 27: Settings → FTP history. Replaces the list with the edited one (invalid rows are
  // dropped) and makes today's FTP the latest entry's. An empty list clears the history, so every
  // ride goes back to being measured against the current FTP.
  const saveFtpHistory = (list) => {
    const cleaned = cleanFtpHistory(list);
    setFtpHistory(cleaned);
    if (cleaned.length > 0) setCurrentFTP(ftpOnDate(cleaned, toLocalDateStr(new Date()), currentFTP));
    markDataChanged();
    return cleaned;
  };

  // Session 27: Settings → "Re-score my rides". previewRescore() changes nothing: it returns how
  // many rides would change and the Fitness/Fatigue/Form (CTL/ATL/TSB) before and after.
  const previewRescore = () => {
    const result = rescoreRides(history, ftpHistory, currentFTP);
    return {
      changed: result.changed,
      updates: result.updates,
      before: calculateTrainingLoads(history),
      after: calculateTrainingLoads(result.history),
    };
  };

  // Apply a preview: snapshot each affected ride's old numbers on this device for Undo, then set
  // the new ones. Only TSS and IF change; levels, zones and intervals are untouched.
  const applyRescore = (preview) => {
    const snapshot = {};
    Object.entries(preview.updates).forEach(([id, u]) => { snapshot[id] = u.before; });
    try {
      localStorage.setItem(RESCORE_UNDO_KEY, JSON.stringify(snapshot));
      setRescoreUndoAvailable(true);
    } catch { setRescoreUndoAvailable(false); /* storage unavailable: apply without Undo */ }
    setHistory(prev => prev.map(w => {
      const u = preview.updates[w.id];
      return u ? { ...w, tss: u.after.tss, intensityFactor: u.after.intensityFactor } : w;
    }));
    markDataChanged();
  };

  // Put back the numbers saved by applyRescore(). Returns true if anything was restored.
  const undoRescore = () => {
    const snap = readRescoreSnapshot();
    clearRescoreSnapshot();
    setRescoreUndoAvailable(false);
    if (!snap) return false;
    setHistory(prev => prev.map(w => (snap[w.id] ? { ...w, tss: snap[w.id].tss, intensityFactor: snap[w.id].intensityFactor } : w)));
    markDataChanged();
    return true;
  };

  // Settings → Reset progression levels (the caller confirms first).
  const resetLevels = () => {
    const resetLevelsObj = { ...DEFAULT_LEVELS };
    setLevels(resetLevelsObj);
    setDisplayLevels(resetLevelsObj);
    setLastWorkedDates({});
    clearRecalcSnapshot();
    setRecalcUndoAvailable(false);
    markDataChanged();
  };

  // V2 Phase 7 §7.4: Settings → "Recalculate levels from my rides". previewRecalculation()
  // changes nothing; it returns { before, after } per zone (both with decay applied as of
  // today, as the level bars show them) plus the raw result to pass to applyRecalculation().
  const previewRecalculation = () => {
    const result = recalculateLevelsFromHistory(history, currentFTP, ftpHistory);
    return {
      ...result,
      before: effectiveLevels,
      after: applyDecay(result.levels, result.lastWorkedDates),
    };
  };

  // Apply a preview: snapshot the current levels/lastWorkedDates on this device for Undo,
  // then replace them. Rides are never rewritten.
  const applyRecalculation = (preview) => {
    try {
      localStorage.setItem(RECALC_UNDO_KEY, JSON.stringify({ levels, lastWorkedDates, savedAt: new Date().toISOString() }));
      setRecalcUndoAvailable(true);
    } catch { setRecalcUndoAvailable(false); /* storage unavailable: apply without Undo */ }
    const next = { ...levels, ...preview.levels };
    setLevels(next);
    setDisplayLevels(next);
    setLastWorkedDates(preview.lastWorkedDates);
    markDataChanged();
  };

  // Restore the snapshot taken by applyRecalculation(). Returns true if it was restored.
  const undoRecalculation = () => {
    const snap = readRecalcSnapshot();
    clearRecalcSnapshot();
    setRecalcUndoAvailable(false);
    if (!snap || !snap.levels) return false;
    setLevels(snap.levels);
    setDisplayLevels(snap.levels);
    setLastWorkedDates(snap.lastWorkedDates || {});
    markDataChanged();
    return true;
  };

  // Settings → "Old imported rides" (V2 Phase 4). Old CSV/API imports that were never given a
  // zone clutter the "needs zone" alert and list forever if the user genuinely doesn't have
  // the data to classify them. This sets `historical: true` on them so they're excluded from
  // ridesNeedingZone() and the Today alert count, without deleting anything. "Show them again"
  // reverses it. The caller confirms before calling hideOldImportedRides.
  const oldImportedRideCount = () =>
    history.filter(w => w.rideType !== 'Outdoor' && w.zone == null && w.source === 'imported' && !w.historical).length;

  const hideOldImportedRides = () => {
    setHistory(prev => prev.map(w =>
      (w.rideType !== 'Outdoor' && w.zone == null && w.source === 'imported' && !w.historical)
        ? { ...w, historical: true }
        : w
    ));
    markDataChanged();
  };

  const showOldImportedRides = () => {
    setHistory(prev => prev.map(w => w.historical ? { ...w, historical: false } : w));
    markDataChanged();
  };

  // ---------------- export / import / sync ----------------
  const exportData = () => {
    const now = new Date().toISOString();
    // Include all user data in export
    const data = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      syncVersion: 1,
      deviceId: null,
      lastSyncedAt: lastSyncedAt || null,
      exportedAt: now,
      levels,
      history,
      ftp: currentFTP,
      ftpHistory,
      intervalsFTP: intervalsFTP,
      event,
      userProfile,
      vo2maxEstimates,
      powerCurveData,
      lastWorkedDates,
    }, null, 2);
    setExportedAt(now);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    // Better filename with timestamp
    const timestamp = toLocalDateStr(new Date()); // YYYY-MM-DD
    a.download = `casey-rides-backup-${timestamp}.json`;
    a.click();
    URL.revokeObjectURL(url); // Clean up
    return a.download;
  };

  // Read a backup file. Resolves the parsed object (the caller shows what it contains and
  // confirms before restoreBackup). Rejects with a friendly message on a bad file.
  const readBackupFile = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const parsed = JSON.parse(e.target.result);
        if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
        resolve(parsed);
      } catch (err) {
        reject(new Error('Invalid file format. Please check the file and try again.'));
      }
    };
    reader.onerror = () => reject(new Error('Could not read this file.'));
    reader.readAsText(file);
  });

  // Replace local data with a parsed backup. Body moved verbatim from importData().
  // Returns the number of rides restored.
  const restoreBackup = (parsed) => {
    if (parsed.levels) {
      setLevels(parsed.levels);
      setDisplayLevels(parsed.levels);
    }
    if (parsed.history) setHistory(parsed.history);
    // Import FTP data if available
    if (parsed.ftp) setCurrentFTP(parsed.ftp);
    // The backup's FTP and its FTP history go together: an older backup with no history clears it.
    if (parsed.ftp) setFtpHistory(cleanFtpHistory(parsed.ftpHistory));
    if (parsed.intervalsFTP) setIntervalsFTP(parsed.intervalsFTP);
    // Import user profile and event if available
    if (parsed.userProfile) setUserProfile(parsed.userProfile);
    if (parsed.event) setEvent(parsed.event);
    if (parsed.vo2maxEstimates) setVo2maxEstimates(parsed.vo2maxEstimates);
    if (parsed.powerCurveData) setPowerCurveData(parsed.powerCurveData);
    if (parsed.lastWorkedDates) setLastWorkedDates(parsed.lastWorkedDates);
    clearRecalcSnapshot();
    setRecalcUndoAvailable(false);
    clearRescoreSnapshot();
    setRescoreUndoAvailable(false);
    markDataChanged();
    return parsed.history?.length || 0;
  };

  const handleDriveSync = async () => {
    setIsDriveSyncing(true);
    setDriveSyncStatus(null);

    try {
      GoogleDriveSync.init();

      // Prepare current local data for sync
      // Pass exportedAt as-is (null if no local changes yet).
      // The sync module treats null as epoch 0, so remote data always wins over a fresh/empty app.
      console.log('[handleDriveSync] exportedAt:', exportedAt, '| history length:', history.length);
      const localData = {
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 1,
        exportedAt: exportedAt,
        lastSyncedAt: lastSyncedAt,
        levels,
        history,
        ftp: currentFTP,
        ftpHistory,
        intervalsFTP,
        event,
        userProfile,
        vo2maxEstimates,
        powerCurveData,
        lastWorkedDates,
      };

      // Perform sync
      const result = await GoogleDriveSync.sync(localData, (remoteData) => {
        // Pull callback: update local state with remote data
        console.log('[handleDriveSync] Pull callback fired! Remote rides:', (remoteData.history || []).length);
        if (remoteData.levels) {
          setLevels(remoteData.levels);
          setDisplayLevels(remoteData.levels);
        }
        if (remoteData.history) setHistory(remoteData.history);
        if (remoteData.ftp) setCurrentFTP(remoteData.ftp);
        if (remoteData.ftp) setFtpHistory(cleanFtpHistory(remoteData.ftpHistory));
        if (remoteData.intervalsFTP) setIntervalsFTP(remoteData.intervalsFTP);
        if (remoteData.event) setEvent(remoteData.event);
        if (remoteData.userProfile) setUserProfile(remoteData.userProfile);
        if (remoteData.vo2maxEstimates) setVo2maxEstimates(remoteData.vo2maxEstimates);
        if (remoteData.powerCurveData) setPowerCurveData(remoteData.powerCurveData);
        if (remoteData.exportedAt) setExportedAt(remoteData.exportedAt);
        if (remoteData.lastSyncedAt) setLastSyncedAt(remoteData.lastSyncedAt);
        if (remoteData.lastWorkedDates) setLastWorkedDates(remoteData.lastWorkedDates);
      });

      setDriveSyncStatus(result);

      // Any successful sync (push, pull or already up to date) means this device now matches
      // Drive, so record it — the "Unsynced changes" state compares exportedAt against this.
      if (result.status !== 'error') {
        const now = new Date().toISOString();
        setLastSyncedAt(now);
        // If exportedAt was null (first-ever sync), set it so future syncs compare correctly
        if (result.action === 'push' && !exportedAt) {
          setExportedAt(now);
        }
      }

      // Clear status after 5 seconds
      setTimeout(() => setDriveSyncStatus(null), 5000);
      return result;
    } catch (error) {
      console.error('Drive sync error:', error);
      const failure = {
        status: 'error',
        message: 'Sync failed: ' + error.message
      };
      setDriveSyncStatus(failure);
      return failure;
    } finally {
      setIsDriveSyncing(false);
    }
  };

  // "Copy for Claude" text (the Today screen copies it to the clipboard).
  const buildCopyText = () => buildAnalysisText({ history, currentFTP, currentEftp, event, loads, rampRate, bestCurves, userProfile, ftpHistory });

  const value = {
    // state
    levels, displayLevels, animatingZone, history, recentChanges, lastWorkedDates,
    currentFTP, ftpHistory, intervalsFTP, event, userProfile, vo2maxEstimates, powerCurveData,
    exportedAt, lastSyncedAt, isDriveSyncing, driveSyncStatus, eftpPromptedValue,
    lastLoggedWorkout, hasUnsyncedChanges, maxhrPromptedValue, alertDismissals, recalcUndoAvailable,
    rescoreUndoAvailable,
    // Log Ride form
    formData, setFormData, editingRide, pendingFitDetail, setPendingFitDetail,
    // derived
    effectiveLevels, eftpTimeline, currentEftp, loads, trainingStatus, trainingResponseInfo,
    fitnessSeries, rampRate, bestCurves, rideRecords, maxHrObserved,
    calculateTSS, calculateIF, ftpOn,
    // actions
    saveRide: handleLogWorkout,
    closePostLogSummary,
    startEditRide: handleEditRide,
    closeRideForm,
    deleteRide: handleDeleteWorkout,
    importRideFile, applyRideImport, attachRideFile,
    rateRide: handleRateRide,
    redetectRide: handleRedetectRide, redetectCandidates, redetectAll: handleRedetectAll,
    saveEvent: handleSaveEvent, deleteEvent: handleDeleteEvent,
    saveProfile, resetLevels, saveFtpHistory,
    previewRescore, applyRescore, undoRescore,
    previewRecalculation, applyRecalculation, undoRecalculation, formStructureLevel,
    oldImportedRideCount, hideOldImportedRides, showOldImportedRides,
    exportData, readBackupFile, restoreBackup,
    syncWithDrive: handleDriveSync,
    resolveEftpAlert, resolveMaxHrAlert, dismissAlert,
    buildCopyText,
    markDataChanged,
  };

  return <AppDataContext.Provider value={value}>{children}</AppDataContext.Provider>;
}
