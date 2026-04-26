'use strict';

/**
 * cost-meter.js — reads Claude Code session jsonl logs, sums tokens, applies
 * pricing, returns daily/weekly/last-turn cost summary.
 *
 * Source of truth: ~/.claude/projects/<safe-cwd>/<sessionId>.jsonl
 * Each assistant turn has .message.usage = { input_tokens, output_tokens,
 *   cache_creation_input_tokens, cache_read_input_tokens, service_tier }
 *
 * Pricing (per million tokens):
 *   sonnet:  $3 in / $15 out / $3.75 cache_create / $0.30 cache_read
 *   haiku:   $1 in / $5  out / $1.25 cache_create / $0.10 cache_read
 *   opus:    $15 in / $75 out / $18.75 cache_create / $1.50 cache_read
 *   gemini-2.5: $0.15 in / $0.60 out
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

// ── Pricing ───────────────────────────────────────────────────────────────
const PRICING = {
  // model regex → rates
  opus:   { in: 15.00, out: 75.00, cacheCreate: 18.75, cacheRead: 1.50 },
  sonnet: { in: 3.00,  out: 15.00, cacheCreate: 3.75,  cacheRead: 0.30 },
  haiku:  { in: 1.00,  out: 5.00,  cacheCreate: 1.25,  cacheRead: 0.10 },
  gemini: { in: 0.15,  out: 0.60,  cacheCreate: 0.0,   cacheRead: 0.0  },
  unknown:{ in: 3.00,  out: 15.00, cacheCreate: 3.75,  cacheRead: 0.30 }, // assume sonnet
};
function rateFor(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('opus')) return PRICING.opus;
  if (m.includes('haiku')) return PRICING.haiku;
  if (m.includes('sonnet')) return PRICING.sonnet;
  if (m.includes('gemini')) return PRICING.gemini;
  return PRICING.unknown;
}
function costForUsage(model, u) {
  if (!u) return 0;
  const r = rateFor(model);
  return (
    ((u.input_tokens || 0) * r.in) +
    ((u.output_tokens || 0) * r.out) +
    ((u.cache_creation_input_tokens || 0) * r.cacheCreate) +
    ((u.cache_read_input_tokens || 0) * r.cacheRead)
  ) / 1_000_000;
}

// ── JSONL scanner ─────────────────────────────────────────────────────────
function listSessionFiles() {
  const out = [];
  if (!fs.existsSync(PROJECTS_DIR)) return out;
  for (const proj of fs.readdirSync(PROJECTS_DIR)) {
    const dir = path.join(PROJECTS_DIR, proj);
    let stat; try { stat = fs.statSync(dir); } catch { continue; }
    if (!stat.isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.jsonl')) out.push({ project: proj, file: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function parseLineSafe(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function* turnsInFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const obj = parseLineSafe(line);
    if (!obj) continue;
    if (obj.type === 'assistant' && obj.message && obj.message.usage) {
      yield {
        ts: obj.timestamp || obj.ts || null,
        model: obj.message.model || obj.model || 'unknown',
        usage: obj.message.usage,
        sessionId: obj.sessionId || obj.session_id || null,
      };
    }
  }
}

// ── Public API ────────────────────────────────────────────────────────────
function summary(opts = {}) {
  const { sinceMs } = opts;
  const now = Date.now();
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const startOfWeek  = new Date(); startOfWeek.setDate(startOfWeek.getDate() - 7); startOfWeek.setHours(0, 0, 0, 0);

  const totals = {
    today:  { turns: 0, cost: 0, in: 0, out: 0, cacheCreate: 0, cacheRead: 0, byModel: {} },
    week:   { turns: 0, cost: 0, in: 0, out: 0, cacheCreate: 0, cacheRead: 0, byModel: {} },
    month:  { turns: 0, cost: 0, in: 0, out: 0, cacheCreate: 0, cacheRead: 0, byModel: {} },
    all:    { turns: 0, cost: 0, in: 0, out: 0, cacheCreate: 0, cacheRead: 0, byModel: {} },
  };
  // 14-day sparkline (cost per day, oldest → newest)
  const startOfMonth = new Date(); startOfMonth.setDate(1); startOfMonth.setHours(0,0,0,0);
  const daily = {}; // YYYY-MM-DD → cost
  for (let i = 0; i < 14; i++) {
    const d = new Date(startOfToday); d.setDate(d.getDate() - i);
    daily[d.toISOString().slice(0,10)] = 0;
  }
  let lastTurn = null; let lastTurnTs = 0;

  const files = listSessionFiles();
  for (const { file, mtime } of files) {
    if (sinceMs && mtime < sinceMs) continue;
    let it;
    try { it = turnsInFile(file); } catch { continue; }
    for (const t of it) {
      const ts = t.ts ? new Date(t.ts).getTime() : mtime;
      const cost = costForUsage(t.model, t.usage);
      const u = t.usage;
      const tally = (bucket) => {
        bucket.turns++;
        bucket.cost += cost;
        bucket.in += (u.input_tokens || 0);
        bucket.out += (u.output_tokens || 0);
        bucket.cacheCreate += (u.cache_creation_input_tokens || 0);
        bucket.cacheRead += (u.cache_read_input_tokens || 0);
        const key = (t.model || 'unknown').replace(/-2025\d{4}$/, '');
        if (!bucket.byModel[key]) bucket.byModel[key] = { turns: 0, cost: 0 };
        bucket.byModel[key].turns++;
        bucket.byModel[key].cost += cost;
      };
      tally(totals.all);
      if (ts >= startOfMonth.getTime()) tally(totals.month);
      if (ts >= startOfWeek.getTime()) tally(totals.week);
      if (ts >= startOfToday.getTime()) tally(totals.today);
      const dayKey = new Date(ts).toISOString().slice(0,10);
      if (daily[dayKey] !== undefined) daily[dayKey] += cost;
      if (ts > lastTurnTs) { lastTurnTs = ts; lastTurn = { ts, model: t.model, cost, tokens: (u.input_tokens || 0) + (u.output_tokens || 0) }; }
    }
  }
  // Compute projections
  const dayOfMonth = new Date().getDate();
  const daysInMonth = new Date(new Date().getFullYear(), new Date().getMonth()+1, 0).getDate();
  const monthRunRate = totals.month.cost / Math.max(1, dayOfMonth);
  const projection = {
    monthEnd: monthRunRate * daysInMonth,
    weekEnd: (totals.week.cost / Math.max(1, 7 - Math.round((Date.now() - startOfWeek.getTime()) / 86400000))) * 7,
    dailyAvg14d: Object.values(daily).reduce((a,b)=>a+b,0) / 14,
  };
  // Sparkline: oldest → newest, 14 days
  const sparkline = Object.keys(daily).sort().map(k => ({ date: k, cost: +daily[k].toFixed(4) }));
  return { ...totals, lastTurn, projection, sparkline, scannedAt: now };
}

module.exports = { summary, costForUsage, rateFor, PRICING };

// CLI
if (require.main === module) {
  const s = summary();
  console.log(JSON.stringify({
    today:  { turns: s.today.turns,  cost: +s.today.cost.toFixed(4),  byModel: s.today.byModel },
    week:   { turns: s.week.turns,   cost: +s.week.cost.toFixed(4) },
    lastTurn: s.lastTurn ? { model: s.lastTurn.model, cost: +s.lastTurn.cost.toFixed(4), tokens: s.lastTurn.tokens } : null,
  }, null, 2));
}
