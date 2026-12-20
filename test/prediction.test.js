// 疲劳预测引擎的回归测试。
// 每一组都对应一个真实出过问题的场景：短生命周期素材被切空基准段、
// 非 Meta 平台套用 Meta 的频次上限、窗口跌幅被当成日跌幅、以及单天噪声直接报警。
import test from 'node:test';
import assert from 'node:assert/strict';
import { FatiguePredictor } from '../src/services/prediction.js';

const day = (ctr, cvr = 0.03, roas = 4, frequency = 2) => ({ ctr, cvr, roas, frequency, spend: 100 });

/** 前 half 天走基准值，后 half 天按 drop 比例下跌 */
const series = (days, drop) =>
  Array.from({ length: days }, (_, i) =>
    day(i < Math.ceil(days / 2) ? 0.05 : 0.05 * (1 - drop))
  );

const flat = (days, frequency = 2) =>
  Array.from({ length: days }, () => day(0.05, 0.03, 4, frequency));

test('少于 3 天的数据不给预测', () => {
  const p = new FatiguePredictor();
  for (const n of [0, 1, 2]) {
    const r = p.predict(flat(n));
    assert.equal(r.status, 'unknown');
    assert.equal(r.confidence, 0);
  }
  assert.equal(p.predict(null).status, 'unknown');
  assert.equal(p.predict(undefined).status, 'unknown');
});

test('基准段永远不为空 —— 3 到 7 天的素材也要有真实基准', () => {
  const p = new FatiguePredictor();
  // 回归：以前用 slice(0, -7) 切基准段，n<=7 时基准段是空的，
  // 所有指标都跟 0 比较，change 恒为 +100%，任何暴跌都显示 healthy。
  for (let n = 3; n <= 7; n++) {
    const r = p.predict(series(n, 0.8));
    assert.ok(r.metricsChange.ctr.baseline > 0, `n=${n} 基准段被切空了`);
    assert.ok(r.metricsChange.ctr.change < 0, `n=${n} 跌了 80% 却算成上涨`);
    assert.notEqual(r.status, 'healthy', `n=${n} 跌了 80% 还判 healthy`);
  }
});

test('对比窗口不超过序列的一半，且最长 7 天', () => {
  const p = new FatiguePredictor();
  assert.equal(p.predict(flat(3)).window, 1);
  assert.equal(p.predict(flat(6)).window, 3);
  assert.equal(p.predict(flat(14)).window, 7);
  assert.equal(p.predict(flat(60)).window, 7);
});

test('频次上限按平台取，不是一律套 Meta 的 5', () => {
  const p = new FatiguePredictor();
  const expected = { meta: 5, tiktok: 8, google: 10, pinterest: 7, linkedin: 6 };
  for (const [platform, limit] of Object.entries(expected)) {
    assert.equal(p.frequencyLimitFor(platform), limit, `${platform} 的上限取错了`);
    assert.equal(p.predict(flat(14), { platform }).metricsChange.frequency.limit, limit);
  }
  // 平台大小写不敏感
  assert.equal(p.frequencyLimitFor('Google'), 10);
});

test('平台未知或未传时退回最保守的 Meta 上限', () => {
  const p = new FatiguePredictor();
  assert.equal(p.frequencyLimitFor(undefined), 5);
  assert.equal(p.frequencyLimitFor('snapchat'), 5);
  assert.equal(p.predict(flat(14)).metricsChange.frequency.limit, 5);
});

test('Google 素材频次 6 不该被判疲劳', () => {
  const p = new FatiguePredictor();
  // 回归：以前一律用 meta 的上限 5，频次 6 的 Google 素材（正常范围）
  // 会被直接判 fatigued 并建议 pause。
  const r = p.predict(flat(14, 6), { platform: 'google' });
  assert.equal(r.metricsChange.frequency.isHigh, false);
  assert.equal(r.status, 'healthy');
  assert.equal(r.recommendation, 'keep');
});

test('同一个频次在 Meta 上仍然要报警', () => {
  const p = new FatiguePredictor();
  const r = p.predict(flat(14, 6), { platform: 'meta' });
  assert.equal(r.metricsChange.frequency.isHigh, true);
  assert.equal(r.status, 'fatigued');
  assert.equal(r.recommendation, 'pause');
});

test('小于半程阈值的噪声不报警', () => {
  const p = new FatiguePredictor();
  // 回归：以前 ctr.change < 0 就报 warning，-0.6% 的正常波动也会报。
  for (const drop of [0.001, 0.006, 0.02, 0.07]) {
    const r = p.predict(series(14, drop));
    assert.equal(r.status, 'healthy', `跌 ${(drop * 100).toFixed(1)}% 就报警了`);
  }
});

test('跌幅过了半程阈值才升为 warning', () => {
  const p = new FatiguePredictor();
  // CTR 阈值 15%，半程是 7.5%
  assert.equal(p.predict(series(14, 0.07)).status, 'healthy');
  assert.equal(p.predict(series(14, 0.10)).status, 'warning');
});

test('两个以上指标同时跌破阈值才算 fatigued', () => {
  const p = new FatiguePredictor();
  const decline = Array.from({ length: 14 }, (_, i) =>
    i < 7 ? day(0.05, 0.03, 4) : day(0.05 * 0.6, 0.03 * 0.6, 4 * 0.6)
  );
  const r = p.predict(decline);
  assert.equal(r.metricsChange.ctr.isFatigued, true);
  assert.equal(r.metricsChange.cvr.isFatigued, true);
  assert.equal(r.status, 'fatigued');
  assert.equal(r.recommendation, 'pause');
});

test('单指标跌破阈值只到 warning', () => {
  const p = new FatiguePredictor();
  const r = p.predict(series(14, 0.4));   // 只有 CTR 掉
  assert.equal(r.metricsChange.ctr.isFatigued, true);
  assert.equal(r.metricsChange.cvr.isFatigued, false);
  assert.equal(r.status, 'warning');
  assert.equal(r.recommendation, 'rotate');
});

test('要连续几天掉下去才判疲劳，单天暴跌不算', () => {
  const p = new FatiguePredictor();
  const oneBadDay = [...flat(13), day(0.05 * 0.3, 0.03 * 0.3, 4 * 0.3)];
  const r = p.predict(oneBadDay);
  assert.equal(r.metricsChange.ctr.consecutiveDaysBelow, 1);
  assert.equal(r.metricsChange.requiredRun, 3);
  assert.equal(r.metricsChange.ctr.isFatigued, false);

  const threeBadDays = [...flat(11), ...Array.from({ length: 3 }, () => day(0.05 * 0.3, 0.03 * 0.3, 4 * 0.3))];
  const r2 = p.predict(threeBadDays);
  assert.equal(r2.metricsChange.ctr.consecutiveDaysBelow, 3);
  assert.equal(r2.metricsChange.ctr.isFatigued, true);
});

test('剩余寿命按日衰减率外推，不是按窗口跌幅', () => {
  const p = new FatiguePredictor();
  // 一周跌 25%（日衰减约 4%）：从 75% 跌到 50% 约 10 天，从近期窗口中点（3 天前）算起，
  // 折回今天约 7 天。按窗口跌幅当日跌幅会算出 1 天。
  const r = p.predict(series(14, 0.25));
  assert.equal(r.spanDays, 7);
  assert.ok(r.daysRemaining >= 5 && r.daysRemaining <= 9,
    `一周跌 25%，剩余寿命应在一周上下，实际 ${r.daysRemaining}`);
});

test('疲劳日期 = CTR 跌到基准一半的日子，不是从当前水平再减半', () => {
  const p = new FatiguePredictor();
  // 已经跌了 40%：离基准一半只差 10 个百分点，应该比跌 10% 的素材近得多
  const deep = p.predict(series(14, 0.4));
  const shallow = p.predict(series(14, 0.1));
  assert.ok(deep.daysRemaining < 5, `跌 40% 应在几天内跌破一半，实际 ${deep.daysRemaining}`);
  assert.ok(shallow.daysRemaining > deep.daysRemaining * 3);
  // 已经跌破一半：今天就是疲劳日
  for (const drop of [0.5, 0.75]) {
    const r = p.predict(series(14, drop));
    assert.equal(r.daysRemaining, 0, `drop=${drop} 已跌破基准一半，应为 0 天`);
  }
});

test('跌得越快，剩余寿命越短，且始终是有限的非负数', () => {
  const p = new FatiguePredictor();
  let previous = Infinity;
  for (const drop of [0.10, 0.25, 0.5, 0.75, 0.95]) {
    const r = p.predict(series(14, drop));
    assert.ok(r.daysRemaining >= 0, `drop=${drop} 剩余寿命是负数`);
    assert.ok(Number.isFinite(r.daysRemaining), `drop=${drop} 剩余寿命不是有限数`);
    assert.ok(r.daysRemaining <= previous, `drop=${drop} 跌得更快反而活得更久`);
    previous = r.daysRemaining;
  }
});

test('CTR 归零不会产生 NaN 或 Invalid Date', () => {
  const p = new FatiguePredictor();
  const toZero = [...flat(7), ...Array.from({ length: 7 }, () => day(0, 0, 0, 2))];
  const r = p.predict(toZero);
  assert.equal(r.metricsChange.ctr.change, -1);
  assert.ok(Number.isFinite(r.daysRemaining));
  assert.ok(r.daysRemaining >= 0);
  assert.ok(!Number.isNaN(r.fatigueDate.getTime()));
});

test('还在涨的素材不给疲劳日期（stable），不再硬编码 14 天', () => {
  const p = new FatiguePredictor();
  const rising = Array.from({ length: 14 }, (_, i) => day(0.03 + i * 0.002));
  const r = p.predict(rising);
  assert.ok(r.metricsChange.ctr.change > 0);
  assert.equal(r.status, 'healthy');
  assert.equal(r.fatigueDate, null);
  assert.equal(r.daysRemaining, null);
});

test('缺失字段按 0 处理，不抛异常', () => {
  const p = new FatiguePredictor();
  const partial = Array.from({ length: 10 }, () => ({ ctr: 0.05 }));
  const r = p.predict(partial);
  assert.equal(r.metricsChange.cvr.current, 0);
  assert.equal(r.metricsChange.frequency.current, 0);
  // 平稳序列：没有衰减可外推，daysRemaining 为 null 而不是 NaN
  assert.equal(r.daysRemaining, null);
  assert.ok(!Number.isNaN(r.metricsChange.ctr.change));
});

test('置信度随数据量单调不降', () => {
  const p = new FatiguePredictor();
  let previous = 0;
  for (const n of [3, 7, 14, 30, 60]) {
    const c = p.calculateConfidence(n);
    assert.ok(c >= previous, `n=${n} 置信度反而降了`);
    previous = c;
  }
  assert.equal(p.calculateConfidence(2), 0.3);
  assert.equal(p.calculateConfidence(60), 0.95);
});

/** predict + diagnose, the pair shouldAlert() needs. */
const judge = (rows, platform) => {
  const p = new FatiguePredictor();
  const prediction = p.predict(rows, { platform });
  const diagnosis = p.diagnose(prediction, rows);
  return { p, prediction, diagnosis, meets: p.meetsAlertRule(prediction, diagnosis) };
};

test('alert rule: a clear CTR drop alerts from day 14, not before', () => {
  for (const n of [4, 10, 13]) {
    const r = judge(series(n, 0.4));
    assert.equal(r.prediction.status, 'warning', `n=${n}: the status still shows`);
    assert.equal(r.meets, false, `n=${n}`);
  }
  assert.equal(judge(series(14, 0.4)).meets, true);
});

test('alert rule: a drop inside the creative\'s own noise does not alert', () => {
  // Same average drop (10%) twice; only the second stands out from the day-to-day swings.
  const wobble = (swing) => series(14, 0.1).map((d, i) => ({ ...d, ctr: d.ctr * ((i % 7) % 2 ? 1 + swing : 1 - swing) }));
  const noisy = judge(wobble(0.3));
  const clean = judge(wobble(0.02));
  assert.equal(noisy.prediction.status, 'warning');
  assert.equal(noisy.diagnosis.signals.ctr.evidence.level, 'weak');
  assert.equal(noisy.meets, false);
  assert.equal(clean.meets, true);
});

test('alert rule: CTR has to be slipping, whatever the status', () => {
  const overCap = judge(flat(21, 6), 'meta');
  assert.equal(overCap.prediction.status, 'fatigued');
  assert.equal(overCap.meets, false, 'frequency over the cap alone');
  const postClick = judge(Array.from({ length: 21 }, (_, i) => (i < 14 ? day(0.05) : day(0.05, 0.015, 2))));
  assert.equal(postClick.prediction.status, 'warning');
  assert.equal(postClick.meets, false, 'CVR and ROAS down, CTR flat');
  const rising = judge(Array.from({ length: 14 }, (_, i) => day(0.03 + i * 0.002, i < 7 ? 0.03 : 0.015)));
  assert.equal(rising.prediction.status, 'warning');
  assert.equal(rising.meets, false, 'strong evidence that CTR rose is not a reason to alert');
});

test('alert rule: healthy, unknown and missing input never alert', () => {
  const p = new FatiguePredictor();
  assert.equal(judge(flat(20)).meets, false);
  assert.equal(judge(flat(2)).meets, false);
  assert.equal(p.meetsAlertRule(null, null), false);
  assert.equal(p.shouldAlert({ status: 'warning', daysRemaining: 2 }, null), false, 'no diagnosis, no alert');
});

test('shouldAlert: once per decline, again on a new status or a halved half-life', () => {
  const { p, prediction, diagnosis } = judge(series(14, 0.25));
  const days = prediction.daysRemaining;
  assert.ok(days > 2);
  const after = (previous) => p.shouldAlert(prediction, previous, diagnosis);
  assert.equal(after(null), true, 'first time scored');
  assert.equal(after({ status: 'warning', daysRemaining: days, alertedStatus: 'warning' }), false, 'already told them');
  assert.equal(after({ status: 'warning', daysRemaining: days * 2 + 1, alertedStatus: 'warning' }), true, 'half-life halved');
  assert.equal(after({ status: 'fatigued', daysRemaining: days, alertedStatus: 'fatigued' }), true, 'status changed');
  // null (stable) last time is not a "halving"
  assert.equal(after({ status: 'warning', daysRemaining: null, alertedStatus: 'warning' }), false);
});

test('shouldAlert: a creative that was already in warning still alerts the day it meets the rule', () => {
  const { p, prediction, diagnosis } = judge(series(14, 0.25));
  // Same status as the last sync, but no alert has gone out yet: it was too young, or too noisy.
  assert.equal(p.shouldAlert(prediction, { status: 'warning', days_remaining: prediction.daysRemaining, last_alert_type: null }, diagnosis), true);
});

test('normalizePrediction reads a snake_case DB row, including the last alert', () => {
  const dbRow = { status: 'warning', days_remaining: '20', confidence: '0.850', last_alert_type: 'fatigue_warning' };
  const expected = { status: 'warning', daysRemaining: 20, fatigueDate: null, confidence: 0.85, recommendation: null, alertedStatus: 'warning' };
  assert.deepEqual(FatiguePredictor.normalizePrediction(dbRow), expected);
  assert.deepEqual(FatiguePredictor.normalizePrediction(expected), expected, 'normalizing twice changes nothing');
  assert.equal(FatiguePredictor.normalizePrediction({ ...dbRow, last_alert_type: 'fatigue_detected' }).alertedStatus, 'fatigued');
  assert.equal(FatiguePredictor.normalizePrediction({ ...dbRow, last_alert_type: null }).alertedStatus, null);
});

test('平均值算的是各天的算术平均', () => {
  const p = new FatiguePredictor();
  const avg = p.calculateAverages([day(0.02), day(0.04), day(0.06)]);
  assert.ok(Math.abs(avg.ctr - 0.04) < 1e-12);
  assert.equal(avg.spend, 100);
  // 空数组要返回齐全的零值，包括 spend
  assert.deepEqual(p.calculateBaseline([]), { ctr: 0, cvr: 0, roas: 0, freq: 0, spend: 0 });
});

// ---- Input hygiene and date arithmetic -------------------------------------

const DAY_MS = 864e5;
const START = Date.UTC(2026, 8, 1); // 2026-09-01

/** Dated, non-empty version of series(): what an adapter or the DB actually returns. */
const datedSeries = (days, drop, extra = {}) =>
  series(days, drop).map((d, i) => ({
    ...d,
    date: new Date(START + i * DAY_MS).toISOString().slice(0, 10),
    impressions: 1000,
    ...extra,
  }));

test('(a) addDays is UTC arithmetic, so a DST change does not shift daysRemaining', () => {
  const saved = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const p = new FatiguePredictor();
    // US DST ends 2026-11-01; a ~7 day forecast from here crosses it.
    const now = new Date('2026-10-28T19:00:00Z');
    assert.equal(p.addDays(now, 14).getTime() - now.getTime(), 14 * DAY_MS);
    const r = p.predict(series(14, 0.25), { now });
    assert.ok(r.daysRemaining > 0);
    assert.ok(Number.isInteger(r.daysRemaining));
    assert.equal(r.fatigueDate.getTime() - now.getTime(), r.daysRemaining * DAY_MS);
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});

test('(b) pg DECIMAL strings are coerced to numbers, not concatenated into NaN', () => {
  const p = new FatiguePredictor();
  const now = new Date('2026-10-01T00:00:00Z');
  const numeric = datedSeries(14, 0.4);
  const strings = numeric.map((d) => ({
    ...d,
    ctr: String(d.ctr), cvr: String(d.cvr), roas: String(d.roas),
    frequency: String(d.frequency), spend: String(d.spend), impressions: String(d.impressions),
  }));
  const a = p.predict(numeric, { now });
  const b = p.predict(strings, { now });
  assert.ok(Number.isFinite(b.metricsChange.ctr.current));
  assert.ok(Number.isFinite(b.metricsChange.ctr.change));
  assert.deepEqual(b.metricsChange, a.metricsChange);
  assert.equal(b.status, a.status);
  assert.equal(b.daysRemaining, a.daysRemaining);
});

test('(c) input is sorted by date before analysis', () => {
  const p = new FatiguePredictor();
  const now = new Date('2026-10-01T00:00:00Z');
  const sorted = datedSeries(14, 0.4);
  // Newest-first is how the API's daily_metrics query returns rows; unsorted, a decline reads as a rise.
  const reversed = [...sorted].reverse();
  const a = p.predict(sorted, { now });
  const b = p.predict(reversed, { now });
  assert.ok(b.metricsChange.ctr.change < 0, 'reversed input was analysed as a rising series');
  assert.deepEqual(b.metricsChange, a.metricsChange);
  assert.equal(b.status, 'warning');
});

test('(d) zero-impression days are ignored and 3 non-empty days are required', () => {
  const p = new FatiguePredictor();
  const now = new Date('2026-10-01T00:00:00Z');

  // Two real days plus a week of no delivery: still not enough to predict.
  const mostlyEmpty = [
    ...datedSeries(2, 0),
    ...Array.from({ length: 7 }, (_, i) => ({
      ...day(0, 0, 0, 0),
      date: new Date(START + (2 + i) * DAY_MS).toISOString().slice(0, 10),
      impressions: 0,
    })),
  ];
  const r = p.predict(mostlyEmpty, { now });
  assert.equal(r.status, 'unknown');
  assert.equal(r.daysRemaining, null);

  // Zero-impression days interleaved in a real series change nothing.
  const real = datedSeries(14, 0.4);
  const withGaps = [];
  real.forEach((d, i) => {
    withGaps.push(d);
    if (i % 3 === 0) withGaps.push({ ...day(0, 0, 0, 0), date: d.date, impressions: i % 2 ? '0' : 0 });
  });
  const a = p.predict(real, { now });
  const b = p.predict(withGaps, { now });
  assert.deepEqual(b.metricsChange, a.metricsChange);
  assert.equal(b.window, a.window);
  assert.equal(b.confidence, a.confidence);
});

test('(e) flat or rising trend returns null fatigueDate and daysRemaining', () => {
  const p = new FatiguePredictor();
  const rising = Array.from({ length: 14 }, (_, i) => day(0.03 + i * 0.002));
  for (const input of [flat(14), datedSeries(14, 0), rising]) {
    const r = p.predict(input);
    assert.equal(r.status, 'healthy');
    assert.equal(r.fatigueDate, null);
    assert.equal(r.daysRemaining, null);
  }
  // A real decline still gets a date.
  const declining = p.predict(series(14, 0.4));
  assert.ok(declining.fatigueDate instanceof Date);
  assert.ok(Number.isFinite(declining.daysRemaining));
});

// ---- Fatigue needs the click signal ------------------------------------------------

test('CVR 和 ROAS 都过线但 CTR 没动：是 warning 且保留素材，不是 fatigued', () => {
  const predictor = new FatiguePredictor();
  const day = (ctr, cvr, roas) => ({ ctr, cvr, roas, frequency: 0, impressions: 10000 });
  const rows = [
    ...Array.from({ length: 7 }, () => day(0.02, 0.05, 3)),
    ...Array.from({ length: 7 }, () => day(0.02, 0.03, 1.8)), // CVR -40%, ROAS -40%, CTR flat
  ];
  const p = predictor.predict(rows, { platform: 'tiktok' });
  assert.equal(p.metricsChange.cvr.isFatigued, true);
  assert.equal(p.metricsChange.roas.isFatigued, true);
  assert.equal(p.status, 'warning');
  assert.equal(p.recommendation, 'keep');
});

test('同样的 CVR / ROAS 跌幅，CTR 也跌过半程阈值：就是 fatigued', () => {
  const predictor = new FatiguePredictor();
  const day = (ctr, cvr, roas) => ({ ctr, cvr, roas, frequency: 0, impressions: 10000 });
  const rows = [
    ...Array.from({ length: 7 }, () => day(0.02, 0.05, 3)),
    ...Array.from({ length: 7 }, () => day(0.018, 0.03, 1.8)), // CTR -10% (past halfway of 15%)
  ];
  const p = predictor.predict(rows, { platform: 'tiktok' });
  assert.equal(p.metricsChange.ctr.isFatigued, false);
  assert.equal(p.status, 'fatigued');
  assert.equal(p.recommendation, 'pause');
});

test('频次超上限仍然单独判 fatigued，不需要 CTR 参与', () => {
  const predictor = new FatiguePredictor();
  const rows = Array.from({ length: 14 }, () => ({ ctr: 0.02, cvr: 0.05, roas: 3, frequency: 6, impressions: 10000 }));
  assert.equal(predictor.predict(rows, { platform: 'meta' }).status, 'fatigued');
});

test('warning 的建议：CTR 参与下滑 → rotate；只有 ROAS 在掉 → keep', () => {
  const predictor = new FatiguePredictor();
  const day = (ctr, roas) => ({ ctr, cvr: 0.05, roas, frequency: 0, impressions: 10000 });
  const flat = Array.from({ length: 7 }, () => day(0.02, 3));
  const ctrDown = predictor.predict([...flat, ...Array.from({ length: 7 }, () => day(0.016, 3))], { platform: 'google' });
  assert.equal(ctrDown.status, 'warning');
  assert.equal(ctrDown.recommendation, 'rotate');
  const roasDown = predictor.predict([...flat, ...Array.from({ length: 7 }, () => day(0.02, 2.4))], { platform: 'google' });
  assert.equal(roasDown.status, 'warning');
  assert.equal(roasDown.recommendation, 'keep');
});
