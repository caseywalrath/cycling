import React, { useEffect, useState } from 'react';
import { ZONES, getZoneColor, getZoneName } from '../lib/zones.js';
import { expectedRpe } from '../lib/analysis.js';
import { parseDuration } from '../lib/dates.js';
import { LEVEL_AT_REFERENCE } from '../lib/progression.js';
import { shortDayDate } from '../lib/format.js';
import { estimateLthr, hrTss } from '../lib/load.js';
import { useAppData } from '../state/AppDataContext.jsx';
import { parsePlannedSet, cleanPlanned, resultForDraft, RESULTS, RESULT_LABEL } from '../lib/plannedSet.js';
import { ftpOnDate } from '../lib/ftpHistory.js';
import { Sheet, Button, Chip, SegmentedControl, useToast } from '../components/ui/index.js';
import RpeButtons from '../components/RpeButtons.jsx';

// Log Ride v2 (V2 Plan §4.3). Two entry modes for a new ride — Import file (default) and
// Enter manually — chosen at the top; editing an existing ride always shows the full manual
// form (attaching a file to an already-logged ride is now done from the Ride page's "Attach
// ride file" action instead, with no date guessing). Save stays disabled until the ride is
// valid: duration > 0, NP > 0, and an indoor ride has a zone. No invented defaults.
const inputClass = 'w-full bg-gray-700 rounded-lg px-3 py-2 text-base min-h-[44px]';
const labelClass = 'block text-sm text-gray-400 mb-1';

export default function LogRideSheet({ open, onClose, onSaved, onAttached }) {
  const {
    formData, setFormData, editingRide, pendingFitDetail, setPendingFitDetail,
    saveRide, importRideFile, applyRideImport, attachRideFile, calculateTSS, calculateIF, currentFTP,
    userProfile, formStructureLevel, history, ftpHistory,
  } = useAppData();
  const toast = useToast();

  const [mode, setMode] = useState('import'); // 'import' | 'manual' — ignored while editing
  const [pendingImport, setPendingImport] = useState(null); // { parsed, detection, existingMatch }
  const [showNumbers, setShowNumbers] = useState(false);

  // Reset the sheet's own UI state (not the form — that's AppDataContext's job) each time it
  // opens, so a stale attach card or "Edit numbers" toggle never leaks into the next open.
  useEffect(() => {
    if (open) {
      setMode('import');
      setPendingImport(null);
      setShowNumbers(false);
    }
  }, [open]);

  if (!open) return null;

  const isEdit = !!editingRide;
  const isOutdoor = formData.rideType === 'Outdoor';
  const isIndoor = !isOutdoor;
  const duration = parseDuration(formData.duration);
  const normalizedPower = Number(formData.normalizedPower) || 0;
  // V2 Phase 5 §5.2: a file with heart rate but no power gets HR-based TSS instead, and no
  // NP/IF — Save must not require an NP the file doesn't have.
  const isHrOnlyImport = !!pendingFitDetail && pendingFitDetail.stream && pendingFitDetail.stream.power == null;
  const hrOnlyTss = isHrOnlyImport
    ? hrTss(duration, formData.hrStats?.avg ?? null, userProfile.restingHR, estimateLthr(userProfile))
    : null;
  const canSave = duration > 0
    && (isHrOnlyImport ? hrOnlyTss != null : normalizedPower > 0)
    && (isOutdoor || !!formData.zone);
  // Session 27: measured against the FTP on the ride's date (today's when no FTP history is recorded).
  const currentIF = currentFTP ? calculateIF(normalizedPower, formData.date) : 0;
  const currentTSS = isHrOnlyImport ? hrOnlyTss : calculateTSS(normalizedPower, duration, formData.date);

  const switchToManual = () => {
    setMode('manual');
    setPendingImport(null);
    setPendingFitDetail(null);
    setFormData(prev => ({ ...prev, duration: '', normalizedPower: '', zone: null, workoutLevel: null, workoutLevelSource: null }));
  };

  const handleFileInput = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const result = await importRideFile(file);
      if (result.existingMatch) {
        setPendingImport(result);
      } else {
        applyRideImport(result);
        setShowNumbers(false);
      }
    } catch (err) {
      toast(err.message || 'Could not read this ride file.', { tone: 'error' });
    }
  };

  const handleAttach = () => {
    const { rideId, detection } = attachRideFile(pendingImport.existingMatch, pendingImport);
    setPendingImport(null);
    onAttached(rideId, detection);
  };

  const handleSaveAsNew = () => {
    applyRideImport(pendingImport);
    setPendingImport(null);
    setShowNumbers(false);
  };

  const handleSave = () => {
    if (!canSave) return;
    const result = saveRide();
    onSaved(result);
  };

  const setZone = (zoneId) => setFormData({ ...formData, zone: zoneId });

  // V2 Phase 7 §7.2.3: Workout level. A ride with a file shows the level calculated from its
  // structure (read-only, with "Change"); a manual entry, an override, or a file the model
  // can't score gets a 1–10 stepper in 0.5 steps, pre-filled with a typical session's level.
  const showWorkoutLevel = isIndoor && !!formData.zone && formData.zone !== 'recovery';
  const structureLevel = showWorkoutLevel ? formStructureLevel() : null;
  const overriding = formData.workoutLevelSource === 'manual';
  const stepperValue = formData.workoutLevel != null && Number.isFinite(Number(formData.workoutLevel))
    ? Number(formData.workoutLevel) : LEVEL_AT_REFERENCE;
  const setLevel = (v) => setFormData({
    ...formData,
    workoutLevel: Math.min(10, Math.max(1, Math.round(v * 2) / 2)),
    workoutLevelSource: 'manual',
  });

  // Session 32: planned main set (pre-filled from the workout name) and its result.
  const namePlan = parsePlannedSet(formData.name);
  const planValue = formData.planned || namePlan || { reps: '', minutes: '', pct: '' };
  const setPlanField = (key, value) => setFormData({
    ...formData,
    planned: { ...planValue, [key]: value === '' ? '' : Number(value) },
  });
  const editRide = isEdit ? history.find(w => w.id === editingRide) : null;
  const draftEntry = isIndoor && cleanPlanned(planValue) ? resultForDraft(history, {
    ...(editRide || {}), ...formData, planned: cleanPlanned(planValue), resultOverride: null,
    id: editingRide ?? undefined,
    intervalData: pendingFitDetail?.detection ?? editRide?.intervalData ?? null,
  }, (w) => ftpOnDate(ftpHistory, w.date, currentFTP)) : null;
  const autoLabel = draftEntry?.result ? `Auto: ${RESULT_LABEL[draftEntry.result]}` : 'Auto';

  const importedSummary = !isEdit && mode === 'import' && pendingFitDetail && !pendingImport;
  const showManualFields = isEdit || mode === 'manual' || (importedSummary && showNumbers);

  return (
    <Sheet
      open
      onClose={onClose}
      title={isEdit ? 'Edit ride' : 'Log ride'}
      footer={
        <Button variant="primary" block disabled={!canSave} onClick={handleSave}>
          {isEdit ? 'Update ride' : 'Save ride'}
        </Button>
      }
    >
      {/* Mode selector — new rides only */}
      {!isEdit && (
        <SegmentedControl
          ariaLabel="Entry mode"
          className="mb-4"
          value={mode}
          onChange={(v) => (v === 'manual' ? switchToManual() : setMode(v))}
          options={[
            { value: 'import', label: 'Import file' },
            { value: 'manual', label: 'Enter manually' },
          ]}
        />
      )}

      {/* Import mode */}
      {!isEdit && mode === 'import' && (
        <div className="mb-4">
          {pendingImport ? (
            /* Inline "attach to existing ride?" card — replaces the old window.confirm. */
            <div className="bg-gray-700 rounded-xl p-3">
              <p className="text-base text-gray-200">
                You already logged <strong>{pendingImport.existingMatch.name || pendingImport.existingMatch.notes || 'a ride'}</strong> on{' '}
                {shortDayDate(pendingImport.existingMatch.date)} ({pendingImport.existingMatch.duration} min).
              </p>
              <div className="flex flex-col gap-2 mt-3">
                <Button variant="primary" block onClick={handleAttach}>Attach this file to it</Button>
                <Button variant="secondary" block onClick={handleSaveAsNew}>Save as a new ride</Button>
              </div>
            </div>
          ) : importedSummary ? (
            <div>
              <div className="bg-gray-700 rounded-xl p-3 text-sm space-y-1.5">
                <div className="flex justify-between"><span className="text-gray-400">Date</span><span className="tabular-nums">{shortDayDate(formData.date)}</span></div>
                <div className="flex justify-between"><span className="text-gray-400">Type</span><span>{formData.rideType}</span></div>
                <div className="flex justify-between"><span className="text-gray-400">Duration</span><span className="tabular-nums">{formData.duration} min</span></div>
                {isOutdoor && (
                  <>
                    <div className="flex justify-between"><span className="text-gray-400">Distance</span><span className="tabular-nums">{formData.distance} mi</span></div>
                    <div className="flex items-center justify-between">
                      <label htmlFor="ride-elevation-import" className="text-gray-400">Elevation</label>
                      <span className="flex items-center gap-1">
                        <input id="ride-elevation-import" type="number" inputMode="numeric"
                          value={formData.elevation || ''}
                          onChange={(e) => setFormData({ ...formData, elevation: parseInt(e.target.value) || 0 })}
                          min="0" max="30000" placeholder="0"
                          className="w-20 bg-gray-600 rounded-md px-2 text-right text-base tabular-nums min-h-[44px]" />
                        <span className="tabular-nums">ft</span>
                      </span>
                    </div>
                  </>
                )}
                {isHrOnlyImport ? (
                  <>
                    {formData.hrStats?.avg != null && (
                      <div className="flex justify-between"><span className="text-gray-400">Avg heart rate</span><span className="tabular-nums">{formData.hrStats.avg} bpm</span></div>
                    )}
                    <div className="flex justify-between">
                      <span className="text-gray-400">TSS</span>
                      <span className="tabular-nums">{currentTSS != null ? `${currentTSS} (from heart rate)` : 'Add resting HR in Settings to estimate'}</span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex justify-between"><span className="text-gray-400">Normalized Power</span><span className="tabular-nums">{formData.normalizedPower}W</span></div>
                    <div className="flex justify-between"><span className="text-gray-400">Estimated TSS</span><span className="tabular-nums">{currentTSS}</span></div>
                    <div className="flex justify-between"><span className="text-gray-400">Intensity Factor</span><span className="tabular-nums">{currentIF.toFixed(2)}</span></div>
                  </>
                )}
                {pendingFitDetail.detection ? (
                  <div className="flex justify-between pt-1.5 border-t border-gray-600">
                    <span className="text-gray-400">Detected</span>
                    <span className="font-mono text-yellow-400">{pendingFitDetail.detection.label}</span>
                  </div>
                ) : (
                  <div className="text-gray-400 pt-1.5 border-t border-gray-600">No structured intervals detected.</div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setShowNumbers(v => !v)}
                className="min-h-[44px] mt-1 text-base text-blue-400 hover:text-blue-300"
              >
                {showNumbers ? 'Hide numbers' : 'Edit numbers'}
              </button>
            </div>
          ) : (
            <label className="flex items-center justify-center gap-2 min-h-[56px] bg-gray-700 hover:bg-gray-600 text-gray-100 text-base font-medium rounded-xl cursor-pointer transition">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 16V4M7 9l5-5 5 5M4 20h16" />
              </svg>
              Import ride file (.fit or .tcx)
              <input type="file" accept=".fit,.FIT,.tcx,.TCX" onChange={handleFileInput} className="hidden" />
            </label>
          )}
        </div>
      )}

      {/* Manual numeric fields — manual mode, edit mode, or "Edit numbers" on an import */}
      {showManualFields && !pendingImport && (
        <div className="mb-4 space-y-3">
          {/* Date gets its own full-width row — iOS renders the native date input's text at
              a larger, non-adjustable size that overflows a half-width grid cell into its
              neighbor. */}
          <div>
            <label className={labelClass} htmlFor="ride-date">Date</label>
            <input id="ride-date" type="date" value={formData.date}
              onChange={(e) => setFormData({ ...formData, date: e.target.value })} className={inputClass} />
          </div>
          <div>
            <label className={labelClass} htmlFor="ride-type">Ride type</label>
            <select id="ride-type" value={formData.rideType}
              onChange={(e) => setFormData({ ...formData, rideType: e.target.value })} className={inputClass}>
              <option value="Indoor">Indoor</option>
              <option value="Outdoor">Outdoor</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass} htmlFor="ride-duration">Duration (min)</label>
              <input id="ride-duration" type="text" inputMode="numeric" value={formData.duration}
                onChange={(e) => setFormData({ ...formData, duration: e.target.value })}
                onBlur={(e) => setFormData({ ...formData, duration: e.target.value === '' ? '' : parseDuration(e.target.value) })}
                placeholder="e.g. 60 or 1h15" className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="ride-np">Normalized Power (W)</label>
              <input id="ride-np" type="number" inputMode="numeric" value={formData.normalizedPower}
                onChange={(e) => setFormData({ ...formData, normalizedPower: e.target.value })}
                placeholder="e.g. 180" min="0" max="600" className={inputClass} />
            </div>
          </div>
          {isOutdoor && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelClass} htmlFor="ride-distance">Distance (mi)</label>
                <input id="ride-distance" type="number" inputMode="decimal" value={formData.distance || ''}
                  onChange={(e) => setFormData({ ...formData, distance: parseFloat(e.target.value) || 0 })}
                  min="0" step="0.1" max="300" className={inputClass} />
              </div>
              <div>
                <label className={labelClass} htmlFor="ride-elevation">Elevation (ft)</label>
                <input id="ride-elevation" type="number" inputMode="numeric" value={formData.elevation || ''}
                  onChange={(e) => setFormData({ ...formData, elevation: parseInt(e.target.value) || 0 })}
                  min="0" max="30000" className={inputClass} />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Fields common to both modes */}
      {!pendingImport && (
        <div className="space-y-4">
          <div>
            <label className={labelClass} htmlFor="ride-name">Ride name</label>
            <input id="ride-name" type="text" value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              placeholder={isOutdoor ? 'Outdoor ride' : 'Indoor ride'} className={inputClass} />
          </div>

          {isIndoor && (
            <div>
              <label className={labelClass}>Zone</label>
              <div className="flex flex-wrap gap-2">
                {ZONES.map((zone) => (
                  <Chip key={zone.id} selected={formData.zone === zone.id} color={getZoneColor(zone.id)} onClick={() => setZone(zone.id)}>
                    {zone.name}
                  </Chip>
                ))}
              </div>
              {pendingFitDetail?.detection && formData.zone !== pendingFitDetail.detection.category && (
                <p className="text-xs text-gray-500 mt-1">Detected as {getZoneName(pendingFitDetail.detection.category)}.</p>
              )}
            </div>
          )}

          {showWorkoutLevel && (
            <div data-workout-level>
              {structureLevel != null && !overriding ? (
                <div className="flex items-center justify-between bg-gray-700 rounded-xl px-3 py-2">
                  <span className="text-base">
                    <span className="text-gray-400">This workout: </span>
                    <span className="font-semibold" style={{ color: getZoneColor(formData.zone) }}>
                      {getZoneName(formData.zone)} <span className="tabular-nums" data-workout-level-value>{structureLevel.toFixed(1)}</span>
                    </span>
                  </span>
                  <button type="button" onClick={() => setLevel(structureLevel)}
                    className="min-h-[44px] min-w-[44px] px-2 text-base text-blue-400 hover:text-blue-300">
                    Change
                  </button>
                </div>
              ) : (
                <div>
                  <label className={labelClass} id="workout-level-label">
                    Workout level <span className="text-gray-500">(1 easy – 10 very hard; 5 is a typical session)</span>
                  </label>
                  <div className="flex items-center gap-3" role="group" aria-labelledby="workout-level-label">
                    <button type="button" aria-label="Lower workout level" disabled={stepperValue <= 1}
                      onClick={() => setLevel(stepperValue - 0.5)}
                      className="min-h-[44px] min-w-[44px] rounded-lg bg-gray-700 hover:bg-gray-600 text-xl font-semibold disabled:opacity-40">−</button>
                    <span className="flex-1 text-center text-2xl font-mono font-bold tabular-nums" data-workout-level-value
                      style={{ color: getZoneColor(formData.zone) }}>
                      {stepperValue.toFixed(1)}
                    </span>
                    <button type="button" aria-label="Raise workout level" disabled={stepperValue >= 10}
                      onClick={() => setLevel(stepperValue + 0.5)}
                      className="min-h-[44px] min-w-[44px] rounded-lg bg-gray-700 hover:bg-gray-600 text-xl font-semibold disabled:opacity-40">+</button>
                  </div>
                  {structureLevel != null && overriding && (
                    <button type="button"
                      onClick={() => setFormData({ ...formData, workoutLevel: null, workoutLevelSource: null })}
                      className="min-h-[44px] mt-1 text-base text-blue-400 hover:text-blue-300">
                      Use calculated level ({structureLevel.toFixed(1)})
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {isIndoor && (
            <div>
              <label className={labelClass}>
                Planned main set{!formData.planned && namePlan ? ' (from name)' : ''}
              </label>
              <div className="flex items-center gap-2 text-base">
                <input type="number" inputMode="numeric" min="1" aria-label="Planned reps" placeholder="reps"
                  value={planValue.reps} onChange={(e) => setPlanField('reps', e.target.value)}
                  className="w-16 min-h-[44px] bg-gray-700 rounded-lg px-2 text-center tabular-nums" />
                <span className="text-gray-400">x</span>
                <input type="number" inputMode="decimal" min="0.5" step="0.5" aria-label="Planned minutes per rep" placeholder="min"
                  value={planValue.minutes} onChange={(e) => setPlanField('minutes', e.target.value)}
                  className="w-16 min-h-[44px] bg-gray-700 rounded-lg px-2 text-center tabular-nums" />
                <span className="text-gray-400">min @</span>
                <input type="number" inputMode="numeric" min="40" max="200" aria-label="Planned percent of FTP" placeholder={formData.zone && formData.zone !== 'recovery' ? 'zone' : '%'}
                  value={planValue.pct ?? ''} onChange={(e) => setPlanField('pct', e.target.value)}
                  className="w-16 min-h-[44px] bg-gray-700 rounded-lg px-2 text-center tabular-nums" />
                <span className="text-gray-400">%</span>
              </div>
              <label className={`${labelClass} mt-3`}>Result</label>
              <div className="grid grid-cols-4 gap-1" role="radiogroup" aria-label="Result">
                {[[null, autoLabel], ...RESULTS.map(r => [r, RESULT_LABEL[r]])].map(([value, label]) => {
                  const active = (formData.resultOverride || null) === value;
                  return (
                    <button key={label} type="button" role="radio" aria-checked={active}
                      onClick={() => setFormData({ ...formData, resultOverride: value })}
                      className={`min-h-[44px] rounded-lg text-sm font-medium ${active ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-300'}`}>
                      {label}
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-gray-500 mt-1">
                {cleanPlanned(planValue)
                  ? 'Clean: every rep at target. Faded: short, but at least your last clean total. Bailed: below it. Pick one to override.'
                  : 'No plan: tap a result if you want one recorded.'}
              </p>
            </div>
          )}

          <div>
            <label className={labelClass}>
              Effort (RPE): <span data-rpe-value className="tabular-nums text-gray-300">{formData.rpe ?? 'Not rated'}</span>
            </label>
            <RpeButtons
              value={formData.rpe}
              expected={expectedRpe({
                rideType: formData.rideType, zone: formData.zone, duration,
                intensityFactor: currentIF > 0 ? currentIF : null,
              })}
              onChange={(rpe) => setFormData({ ...formData, rpe })}
            />
          </div>

          {/* Calculated values preview (manual mode; the import summary already shows these) */}
          {!importedSummary && (
            <div className="bg-gray-700 rounded-xl p-3 grid grid-cols-2 gap-4 text-sm">
              <div>
                <span className="text-gray-400">Estimated TSS: </span>
                <span className="font-mono font-bold tabular-nums">{currentTSS}</span>
              </div>
              <div>
                <span className="text-gray-400">Intensity Factor: </span>
                <span className="font-mono font-bold tabular-nums">{currentIF.toFixed(2)}</span>
              </div>
            </div>
          )}

          <div>
            <label className={labelClass} htmlFor="ride-notes">Notes (optional)</label>
            <textarea id="ride-notes" value={formData.notes}
              onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
              placeholder="How it felt, weather, etc..." className="w-full bg-gray-700 rounded-lg px-3 py-2 text-base h-20" />
          </div>
        </div>
      )}
    </Sheet>
  );
}
