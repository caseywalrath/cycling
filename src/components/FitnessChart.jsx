import React, { useMemo, useState } from 'react';
import { ComposedChart, Line, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine } from 'recharts';
import { parseDateLocal } from '../lib/dates.js';
import { useAppData } from '../state/AppDataContext.jsx';
import { Card, SegmentedControl } from './ui/index.js';

const WINDOWS = [
  { value: 90, label: '90d' },
  { value: 180, label: '180d' },
  { value: 365, label: '1y' },
];

// Ranges longer than this are shown as weekly points so a ~320px phone chart isn't one bar per pixel.
const WEEKLY_ABOVE_DAYS = 90;

const round1 = (n) => Math.round(n * 10) / 10;
const shortDate = (date) => parseDateLocal(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// Group daily points into 7-day weeks counted back from the newest day, so the last point is
// always today. Fitness/Fatigue are the week's last day (they are already rolling averages);
// Form is the week's average.
export const toWeeklyPoints = (daily) => {
  const weeks = [];
  for (let end = daily.length; end > 0; end -= 7) {
    weeks.unshift(daily.slice(Math.max(0, end - 7), end));
  }
  return weeks.map((w) => {
    const last = w[w.length - 1];
    return {
      date: last.date,
      startDate: w[0].date,
      ctl: last.ctl,
      atl: last.atl,
      tsb: w.reduce((sum, d) => sum + d.tsb, 0) / w.length,
    };
  });
};

// One x-axis tick per month: the first point that falls in each new month.
// At 1y only every other month is labelled so the names fit on a phone.
const monthTicks = (data, everyOther) => {
  const ticks = [];
  let lastKey = null;
  let count = 0;
  data.forEach((d) => {
    const key = d.date.slice(0, 7);
    if (key !== lastKey) {
      if (lastKey !== null && (!everyOther || count % 2 === 0)) ticks.push(d.date);
      if (lastKey !== null) count += 1;
      lastKey = key;
    }
  });
  return ticks;
};

const monthLabel = (date) => {
  const dt = parseDateLocal(date);
  const m = dt.toLocaleDateString('en-US', { month: 'short' });
  return dt.getMonth() === 0 ? `${m} '${String(dt.getFullYear()).slice(2)}` : m;
};

const FitnessTooltip = ({ active, payload, showFatigue = true }) => {
  if (!active || !payload || !payload.length) return null;
  const d = payload[0].payload;
  return (
    <div className="bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm">
      <p className="text-gray-300 mb-1">{d.label}</p>
      <p className="text-blue-400 tabular-nums">Fitness (CTL): {d.ctl}</p>
      {showFatigue && <p className="text-orange-400 tabular-nums">Fatigue (ATL): {d.atl}</p>}
      <p className={`tabular-nums ${d.tsb >= 0 ? 'text-green-400' : 'text-red-400'}`}>{d.weekly ? 'Avg form' : 'Form'} (TSB): {d.tsb > 0 ? '+' : ''}{d.tsb}</p>
    </div>
  );
};

// Fitness chart (V2 Phase 6 §6.1.2): CTL/ATL as lines, TSB as bars around zero, one shared
// y-axis (all three are the same TSS-point units — no dual axis). Uses the memoised
// `fitnessSeries`/`rampRate` from AppDataContext (dailyLoadSeries/rampRate, V2 Phase 5).
export default function FitnessChart() {
  const { fitnessSeries, rampRate } = useAppData();
  const [days, setDays] = useState(180);
  const [showFatigue, setShowFatigue] = useState(true);
  const weekly = days > WEEKLY_ABOVE_DAYS;

  const data = useMemo(() => {
    const daily = fitnessSeries.slice(-days);
    const points = weekly ? toWeeklyPoints(daily) : daily;
    return points.map((d) => ({
      date: d.date,
      label: weekly ? `Week of ${shortDate(d.startDate)}` : shortDate(d.date),
      weekly,
      ctl: round1(d.ctl),
      atl: round1(d.atl),
      tsb: round1(d.tsb),
    }));
  }, [fitnessSeries, days, weekly]);

  const ticks = useMemo(() => (weekly ? monthTicks(data, days > 180) : undefined), [data, weekly, days]);

  if (data.length === 0) return null;

  return (
    <Card data-chart="fitness">
      <div className="flex flex-wrap justify-between items-baseline gap-x-3 mb-3">
        <h3 className="font-medium">Fitness</h3>
        {rampRate != null && (
          <span className="text-sm text-gray-400 tabular-nums">
            {rampRate >= 0 ? '+' : ''}{rampRate} fitness / week
          </span>
        )}
      </div>
      <SegmentedControl ariaLabel="Fitness chart range" className="mb-3" options={WINDOWS} value={days} onChange={setDays} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-400 mb-2">
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full inline-block" style={{ background: '#3B82F6' }} />Fitness (CTL)</span>
        <button
          type="button"
          onClick={() => setShowFatigue((v) => !v)}
          aria-pressed={showFatigue}
          className={`flex items-center gap-1.5 -my-2 py-2 ${showFatigue ? '' : 'line-through opacity-50'}`}
        >
          <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ background: '#FB923C' }} />Fatigue (ATL)
        </button>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-full inline-block" style={{ background: '#22C55E' }} />Form (TSB)</span>
      </div>
      <ResponsiveContainer width="100%" height={220}>
        <ComposedChart data={data} margin={{ top: 10, right: 10, left: -10, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
          {weekly ? (
            <XAxis dataKey="date" stroke="#9CA3AF" style={{ fontSize: '12px' }} ticks={ticks} interval={0} tickFormatter={monthLabel} />
          ) : (
            <XAxis dataKey="date" stroke="#9CA3AF" style={{ fontSize: '12px' }} interval="preserveStartEnd" minTickGap={40} tickFormatter={shortDate} />
          )}
          <YAxis stroke="#9CA3AF" style={{ fontSize: '12px' }} width={40} />
          <ReferenceLine y={0} stroke="#4B5563" />
          <Tooltip content={<FitnessTooltip showFatigue={showFatigue} />} />
          <Bar dataKey="tsb" maxBarSize={weekly ? 8 : 3} radius={[1, 1, 1, 1]}>
            {data.map((d, i) => <Cell key={i} fill={d.tsb >= 0 ? '#22C55E' : '#EF4444'} />)}
          </Bar>
          {showFatigue && (
            <Line type="monotone" dataKey="atl" stroke="#FB923C" strokeWidth={weekly ? 1.5 : 2} strokeOpacity={weekly ? 0.6 : 1} dot={false} />
          )}
          <Line type="monotone" dataKey="ctl" stroke="#3B82F6" strokeWidth={weekly ? 3 : 2} dot={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </Card>
  );
}
