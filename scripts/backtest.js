// Score the fatigue engine against what happened next.
//
//   npm run backtest                      simulated portfolio (seeded)
//   npm run backtest -- --seed 3          another simulated portfolio
//   npm run backtest -- --csv daily.csv   your own history
//   npm run backtest -- --json            machine-readable output
//
// CSV columns: creative_id, platform, metric_date, impressions, ctr, cvr, roas, frequency
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { backtest, DEFAULTS } from '../src/services/backtest.js';

const seededRandom = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

// What can happen to a creative, and how often. These shares are assumptions, not
// measurements; precision moves with them, so they are printed with the result.
export const MIX = { stable: 0.40, wearout: 0.35, 'post-click problem': 0.08, 'media price rise': 0.07, 'temporary dip': 0.10 };

export function simulatePortfolio({ creatives = 1000, days = 60, seed = 7 } = {}) {
  const rand = seededRandom(seed);
  const between = (lo, hi) => lo + rand() * (hi - lo);
  const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const count = (n, p) => Math.min(n, Math.max(0, Math.round(n * p + normal() * Math.sqrt(n * p * (1 - p)))));
  const noise = (sd) => Math.exp(normal() * sd);
  const pick = () => {
    let u = rand();
    for (const [kind, p] of Object.entries(MIX)) { if ((u -= p) < 0) return kind; }
    return 'stable';
  };
  return Array.from({ length: creatives }, (_, id) => {
    const kind = pick();
    const platform = ['meta', 'google', 'tiktok'][Math.floor(rand() * 3)];
    const start = Math.floor(between(8, 35));
    const daily = between(0.93, 0.985);
    const dipDays = Math.floor(between(3, 8));
    const base = { impressions: Math.exp(between(Math.log(3000), Math.log(100000))), ctr: between(0.006, 0.025), cvr: between(0.015, 0.05), cpm: between(5, 12) };
    const aov = between(40, 120);
    const freq = { start: between(1, 1.6), perDay: kind === 'wearout' ? between(0.05, 0.15) : between(0.01, 0.06) };
    const rows = Array.from({ length: days }, (_, t) => {
      const worn = t < start ? 1 : daily ** (t - start);
      const weekend = t % 7 >= 5 ? 0.93 : 1;
      let ctr = base.ctr * weekend * noise(0.06);
      let cvr = base.cvr * noise(0.06);
      let cpm = base.cpm * noise(0.05);
      if (kind === 'wearout') { ctr *= Math.max(0.3, worn); cvr *= Math.max(0.6, Math.sqrt(worn)); }
      if (kind === 'post-click problem') cvr *= Math.max(0.6, worn);
      if (kind === 'media price rise') cpm /= Math.max(0.7, worn);
      if (kind === 'temporary dip' && t >= start && t < start + dipDays) ctr *= 0.7;
      const impressions = Math.round(base.impressions * noise(0.1));
      const clicks = count(impressions, ctr);
      const conversions = count(clicks, cvr);
      const spend = (impressions / 1000) * cpm;
      return {
        metric_date: new Date(Date.UTC(2026, 0, 1 + t)).toISOString().slice(0, 10),
        impressions, clicks, conversions, spend, revenue: conversions * aov,
        ctr: impressions ? clicks / impressions : 0,
        cvr: clicks ? conversions / clicks : 0,
        roas: spend ? (conversions * aov) / spend : 0,
        frequency: platform === 'meta' ? freq.start + freq.perDay * t : 0,
      };
    });
    return { id, platform, kind, rows };
  });
}

export function parseCsv(text) {
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const cols = head.split(',').map((c) => c.trim());
  const missing = ['creative_id', 'platform', 'metric_date', 'impressions', 'ctr', 'cvr', 'roas'].filter((c) => !cols.includes(c));
  if (missing.length) throw new Error(`CSV is missing column(s): ${missing.join(', ')}`);
  const byId = new Map();
  for (const line of lines.filter(Boolean)) {
    const cells = line.split(',');
    if (cells.length !== cols.length) throw new Error(`Expected ${cols.length} cells, got ${cells.length}: ${line}`);
    const row = Object.fromEntries(cols.map((c, i) => [c, cells[i].trim()]));
    if (!byId.has(row.creative_id)) byId.set(row.creative_id, { id: row.creative_id, platform: row.platform, rows: [] });
    byId.get(row.creative_id).rows.push(row);
  }
  return [...byId.values()];
}

const pct = (s) => (s.rate === null ? 'n/a' : `${Math.round(s.rate * 100)}% (${s.ci.map((x) => Math.round(x * 100)).join('-')}%)`);

export function format(r, source) {
  const out = [source, `${r.creatives} creatives; CTR really fell 15% or more in ${r.declined}.`, ''];
  for (const [name, x] of Object.entries(r.rules)) {
    out.push(name);
    out.push(`  right when it fires   ${pct(x.precision)}   [${x.alerts} alerted, ${x.unresolved} too recent to judge]`);
    out.push(`  declines it caught    ${pct(x.recall)}`);
    out.push(`  fired before ROAS fell ${pct(x.beforeRoas)}, median ${x.medianLeadDays ?? 'n/a'} days ahead`);
  }
  const h = r.halfLife;
  out.push('', `CTR half-life forecast at the first alert: ${h.compared} creatives reached half; median error ${h.medianErrorDays ?? 'n/a'} days (negative = forecast too early),`);
  out.push(`${pct(h.within7Days)} within 7 days. Another ${h.forecastDayPassedWithoutHalving} passed their forecast day without halving.`);
  out.push('', `An alert is right if CTR is 15% under its launch level within ${DEFAULTS.horizonDays} days. Ranges are 95% intervals.`);
  return out.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--csv');
  const seed = args.includes('--seed') ? Number(args[args.indexOf('--seed') + 1]) : 7;
  if (!Number.isInteger(seed)) throw new Error('--seed must be a whole number');
  const histories = at >= 0 ? parseCsv(fs.readFileSync(args[at + 1], 'utf8')) : simulatePortfolio({ seed });
  const source = at >= 0 ? `Source: ${args[at + 1]}`
    : `Source: SIMULATED portfolio, seed ${seed}, 60 days (${Object.entries(MIX).map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join(', ')})`;
  const result = backtest(histories);
  console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : format(result, source));
}
