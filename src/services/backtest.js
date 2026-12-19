// Backtest: would the engine's alerts have been right?
//
// Replays each creative's history one day at a time. On day t the engine sees only days
// 0..t (the most recent 30, as in production); what happened afterwards is the answer key.
// Pure functions, no I/O: scripts/backtest.js feeds it a CSV export or a simulated portfolio.
//
// The answer key is deliberately NOT the engine's own arithmetic. The engine compares with
// a baseline that slides forward and can absorb part of a decline. Here a decline is
// measured against the creative's launch level, the average of its first 7 days, using
// the same size of drop the engine uses (CTR 15%, ROAS 25%).
import { FatiguePredictor } from './prediction.js';

export const DEFAULTS = {
  launchDays: 7,      // days that set the launch level
  smoothDays: 7,      // a drop must hold as a 7-day average, so one bad day is not a decline
  horizonDays: 14,    // an alert is right if CTR has crossed its line by this many days later
  lookbackDays: 30,   // history the sync service passes to the engine
};

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Middle day of the first `smoothDays` window averaging at or below `level` x launch, or null. */
export function crossingDay(values, level, { launchDays, smoothDays } = DEFAULTS) {
  if (values.length < launchDays + smoothDays) return null;
  const launch = mean(values.slice(0, launchDays));
  if (!(launch > 0)) return null;
  for (let d = launchDays; d + smoothDays <= values.length; d++) {
    if (mean(values.slice(d, d + smoothDays)) <= launch * level) return d + Math.floor(smoothDays / 2);
  }
  return null;
}

// Each rule answers: given the rows up to today, alert or not?
const engineRule = (accept) => (seen, ctx) => accept(ctx.verdict(seen));
export const RULES = {
  'Any alert (warning or fatigued)': engineRule((v) => v.alerting),
  'Alert diagnosed as a creative problem': engineRule((v) => v.alerting && v.creativeProblem),
  // Candidate, not what the engine does today: hold warnings until there are 14 days of
  // history and the CTR drop stands out from this creative's own day-to-day noise.
  'Candidate: 14+ days and at least moderate CTR evidence': (seen, { verdict }) => {
    if (seen.length < 14) return false;
    const { alerting, ctrSlipping, ctrEvidence } = verdict(seen);
    return alerting && ctrSlipping && (ctrEvidence === 'moderate' || ctrEvidence === 'strong');
  },
  'Fatigued only': engineRule((v) => v.prediction.status === 'fatigued'),
  // The one-line rule a media buyer could keep in a spreadsheet.
  'Simple rule: CTR 15% under launch, 3 days running': (seen, { opts }) => {
    if (seen.length < opts.launchDays + 3) return false;
    const line = mean(seen.slice(0, opts.launchDays).map((r) => r.ctr)) * 0.85;
    return seen.slice(-3).every((r) => r.ctr < line);
  },
};

/** Replay one creative. Returns the answer key plus each rule's first alert. */
export function replayCreative({ id, platform, rows: raw }, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const engine = new FatiguePredictor();
  const rows = engine.normalizeMetrics(raw);
  const ctr = rows.map((r) => r.ctr || 0);
  const roas = rows.map((r) => r.roas || 0);
  const truth = {
    ctrDrop: crossingDay(ctr, 1 - engine.thresholds.ctrDropPercent, opts),
    roasDrop: crossingDay(roas, 1 - engine.thresholds.roasDropPercent, opts),
    ctrHalf: crossingDay(ctr, 0.5, opts),
  };

  const cache = new Map();
  const verdict = (seen) => {
    if (!cache.has(seen.length)) {
      const visible = seen.slice(-opts.lookbackDays);
      const prediction = engine.predict(visible, { platform });
      const alerting = prediction.status === 'warning' || prediction.status === 'fatigued';
      const diagnosis = alerting ? engine.diagnose(prediction, visible) : null;
      cache.set(seen.length, {
        prediction,
        alerting,
        creativeProblem: diagnosis?.pattern.isCreativeProblem === true,
        ctrSlipping: alerting && engine.clickSignalInvolved(prediction.metricsChange),
        ctrEvidence: diagnosis?.signals.ctr.evidence.level,
      });
    }
    return cache.get(seen.length);
  };

  // Last day on which a crossing could still have been observed.
  const lastScorable = rows.length - 1 - Math.floor(opts.smoothDays / 2);
  const alerts = {};
  for (const [name, rule] of Object.entries(RULES)) {
    let alert = null;
    for (let t = 0; t < rows.length && !alert; t++) {
      const seen = rows.slice(0, t + 1);
      if (!rule(seen, { verdict, opts })) continue;
      const deadline = t + opts.horizonDays;
      let outcome;
      if (truth.ctrDrop !== null && truth.ctrDrop <= deadline) outcome = 'right';
      else if (deadline <= lastScorable) outcome = 'wrong';
      else outcome = 'unresolved'; // the history ends before the answer is known
      alert = { day: t, outcome, daysRemaining: verdict(seen).prediction.daysRemaining };
    }
    alerts[name] = alert;
  }
  return { id, platform, days: rows.length, lastScorable, truth, alerts };
}

/** 95% Wilson interval for k of n. */
export function wilson(k, n, z = 1.96) {
  if (n === 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

const share = (k, n) => ({ k, n, rate: n ? k / n : null, ci: wilson(k, n) });
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Score a portfolio. One alert per creative, so long histories do not count many times. */
export function backtest(histories, options = {}) {
  const replays = histories.map((h) => replayCreative(h, options));
  const rules = {};
  for (const name of Object.keys(RULES)) {
    const fired = replays.filter((r) => r.alerts[name]);
    const right = fired.filter((r) => r.alerts[name].outcome === 'right');
    const wrong = fired.filter((r) => r.alerts[name].outcome === 'wrong');
    const declined = replays.filter((r) => r.truth.ctrDrop !== null);
    // "Before the drop shows up in ROAS" is only testable where both drops happened.
    const both = declined.filter((r) => r.truth.roasDrop !== null);
    const leads = both.filter((r) => r.alerts[name]).map((r) => r.truth.roasDrop - r.alerts[name].day);
    rules[name] = {
      alerts: fired.length,
      unresolved: fired.length - right.length - wrong.length,
      precision: share(right.length, right.length + wrong.length),
      recall: share(declined.filter((r) => r.alerts[name]).length, declined.length),
      beforeRoas: share(leads.filter((d) => d > 0).length, both.length),
      medianLeadDays: median(leads),
    };
  }

  // Half-life forecast, read at the first alert. A creative that never halved has no actual
  // date to compare with, so those whose forecast day passed are counted, not dropped.
  const errors = [];
  let missed = 0;
  for (const r of replays) {
    const a = r.alerts['Any alert (warning or fatigued)'];
    if (!a || !Number.isFinite(a.daysRemaining)) continue;
    const forecast = a.day + a.daysRemaining;
    if (r.truth.ctrHalf !== null) errors.push(forecast - r.truth.ctrHalf);
    else if (forecast <= r.lastScorable) missed++;
  }
  return {
    creatives: replays.length,
    declined: replays.filter((r) => r.truth.ctrDrop !== null).length,
    rules,
    halfLife: {
      compared: errors.length,
      medianErrorDays: median(errors),
      within7Days: share(errors.filter((e) => Math.abs(e) <= 7).length, errors.length),
      forecastDayPassedWithoutHalving: missed,
    },
  };
}
