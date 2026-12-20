import test from 'node:test';
import assert from 'node:assert/strict';
import { backtest, crossingDay, replayCreative, wilson, RULES, ALERT_RULE, STATUS_RULE } from '../src/services/backtest.js';
import { simulatePortfolio, parseCsv } from '../scripts/backtest.js';

const rowsFrom = (ctrs) => ctrs.map((ctr, t) => ({
  metric_date: new Date(Date.UTC(2026, 0, 1 + t)).toISOString().slice(0, 10),
  impressions: 50000, ctr, cvr: 0.03, roas: 4 * (ctr / 0.02), frequency: 0,
}));
const flat = (n, v = 0.02) => Array(n).fill(v);

test('crossing day is the middle of the first week that averages under the line', () => {
  // Launch level 1. From day 20 on, 0.7. With k low days in a 7-day window the average is
  // 1 - 0.3k/7, which first reaches 0.85 at k = 4: days 17-23, middle day 20.
  const values = [...flat(20, 1), ...flat(20, 0.7)];
  assert.equal(crossingDay(values, 0.85), 20);
  assert.equal(crossingDay(values, 0.5), null);
  assert.equal(crossingDay(flat(13, 1), 0.85), null, 'too short to hold a launch week and a later week');
});

test('one terrible day is not a decline', () => {
  const values = flat(40, 1);
  values[20] = 0.1;
  assert.equal(crossingDay(values, 0.85), null);
});

test('the replay never sees the future: changing later days cannot move an earlier alert', () => {
  const past = [...flat(20), ...flat(8, 0.014)];
  const a = replayCreative({ id: 1, platform: 'google', rows: rowsFrom([...past, ...flat(20, 0.014)]) });
  const b = replayCreative({ id: 1, platform: 'google', rows: rowsFrom([...past, ...flat(20, 0.03)]) });
  assert.ok(a.alerts[STATUS_RULE].day < past.length);
  for (const name of Object.keys(RULES)) {
    if (a.alerts[name]?.day < past.length) assert.equal(b.alerts[name].day, a.alerts[name].day, name);
  }
});

test('a steady creative raises nothing under any rule', () => {
  const r = replayCreative({ id: 1, platform: 'google', rows: rowsFrom(flat(60)) });
  assert.deepEqual(Object.values(r.alerts), Object.keys(RULES).map(() => null));
});

test('the alert rule waits for day 14 where the old rule fired on the status alone', () => {
  const r = replayCreative({ id: 1, platform: 'google', rows: rowsFrom([...flat(7), ...flat(40, 0.012)]) });
  assert.ok(r.alerts[STATUS_RULE].day < 13);
  assert.equal(r.alerts[ALERT_RULE].day, 13); // day 0 is the first, so this is the 14th
});

test('an alert the history is too short to judge is unresolved, not wrong', () => {
  // Three days at 0.015 pull the engine's 7-day average down 10.7%, enough for a warning,
  // but no 7-day window falls 15%, so the decline never counts as real.
  const dip = [...flat(24), ...flat(3, 0.015)];
  const short = replayCreative({ id: 1, platform: 'google', rows: rowsFrom(dip) });
  const long = replayCreative({ id: 1, platform: 'google', rows: rowsFrom([...dip, ...flat(30)]) });
  assert.equal(short.alerts[STATUS_RULE].outcome, 'unresolved');
  assert.equal(long.alerts[STATUS_RULE].outcome, 'wrong');
  assert.equal(backtest([{ id: 1, platform: 'google', rows: rowsFrom(dip) }]).rules[STATUS_RULE].precision.n, 0);
});

test('Wilson interval matches the published value for 8 of 10, and n = 0 has none', () => {
  const [lo, hi] = wilson(8, 10);
  assert.ok(Math.abs(lo - 0.490) < 0.001 && Math.abs(hi - 0.943) < 0.001);
  assert.equal(wilson(0, 0), null);
});

test('the simulated portfolio is reproducible', () => {
  const opts = { creatives: 30, seed: 5 };
  assert.deepEqual(backtest(simulatePortfolio(opts)), backtest(simulatePortfolio(opts)));
  assert.notDeepEqual(simulatePortfolio(opts), simulatePortfolio({ ...opts, seed: 6 }));
});

test('CSV: rows group by creative, strings score like numbers, missing columns are named', () => {
  const rows = rowsFrom([...flat(20), ...flat(20, 0.012)]);
  const cols = ['creative_id', 'platform', 'metric_date', 'impressions', 'ctr', 'cvr', 'roas', 'frequency'];
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => ({ creative_id: 'a1', platform: 'google', ...r })[c]).join(','))].join('\n');
  const parsed = parseCsv(csv);
  assert.equal(parsed.length, 1);
  assert.deepEqual(backtest(parsed), backtest([{ id: 'a1', platform: 'google', rows }]));
  assert.throws(() => parseCsv('creative_id,platform\n1,meta'), /metric_date, impressions, ctr, cvr, roas/);
});
