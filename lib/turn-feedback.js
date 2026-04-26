'use strict';

/**
 * turn-feedback.js — append-only thumbs up/down log per turn,
 * with stats by skill / project / lane / model.
 *
 * Storage: data/turn-feedback.jsonl (one JSON per line)
 * Records: { ts, turnId, vote: 'up'|'down', skill?, project?, lane?, durationMs? }
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.PAVILION_DATA || path.resolve(__dirname, '..', 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
const FEEDBACK_LOG = path.join(DATA_DIR, 'turn-feedback.jsonl');

function record(entry) {
  const row = { ts: Date.now(), ...entry };
  try { fs.appendFileSync(FEEDBACK_LOG, JSON.stringify(row) + '\n'); } catch {}
  return row; // (bayesian-brain integration removed — was openclaw-specific)
}

function* readAll() {
  if (!fs.existsSync(FEEDBACK_LOG)) return;
  const raw = fs.readFileSync(FEEDBACK_LOG, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch {}
  }
}

function stats(filter = {}) {
  let up = 0, down = 0, total = 0;
  const byModel = {};
  const bySkill = {};
  for (const r of readAll()) {
    if (filter.skill && r.skill !== filter.skill) continue;
    if (filter.project && r.project !== filter.project) continue;
    if (filter.lane && r.lane !== filter.lane) continue;
    if (filter.since && r.ts < filter.since) continue;
    total++;
    if (r.vote === 'up') up++;
    else if (r.vote === 'down') down++;
    if (r.skill) {
      if (!bySkill[r.skill]) bySkill[r.skill] = { up: 0, down: 0 };
      bySkill[r.skill][r.vote === 'up' ? 'up' : 'down']++;
    }
  }
  return { total, up, down, winRate: total ? +(up / total).toFixed(3) : null, bySkill };
}

module.exports = { record, stats };

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'stats') console.log(JSON.stringify(stats(), null, 2));
  else if (cmd === 'tail') for (const r of readAll()) console.log(JSON.stringify(r));
  else console.log('Usage: stats | tail');
}
