#!/usr/bin/env node
'use strict';

/**
 * setup.js — One-shot installer for Pavilion.
 *
 * Verifies prereqs, generates a config (with random auth secret), and tells
 * you how to start the server. Idempotent — safe to re-run.
 *
 * Run:   node setup.js
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync, spawnSync } = require('child_process');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const DATA_DIR = path.join(ROOT, 'data');

const c = {
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red:   (s) => `\x1b[31m${s}\x1b[0m`,
  yellow:(s) => `\x1b[33m${s}\x1b[0m`,
  cyan:  (s) => `\x1b[36m${s}\x1b[0m`,
  dim:   (s) => `\x1b[2m${s}\x1b[0m`,
  bold:  (s) => `\x1b[1m${s}\x1b[0m`,
};

console.log(c.bold('\n  Pavilion setup\n'));

let allOk = true;
const check = (label, ok, hint) => {
  console.log(`  ${ok ? c.green('✓') : c.red('✗')} ${label}${ok ? '' : '  ' + c.dim(hint || '')}`);
  if (!ok) allOk = false;
};

// 1. Node version
const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
check(`Node ${process.versions.node}`, nodeMajor >= 18, 'need Node >= 18 — install from nodejs.org');

// 2. Claude Code CLI
let claudeOk = false; let claudeBin = '';
try {
  const out = execSync('claude --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  claudeBin = 'claude';
  claudeOk = true;
  check(`Claude Code CLI: ${out.split('\n')[0]}`, true);
} catch {
  // Try .cmd wrapper on Windows
  try {
    execSync('claude.cmd --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    claudeOk = true;
    check('Claude Code CLI (claude.cmd)', true);
  } catch {
    check('Claude Code CLI', false, 'install: npm install -g @anthropic-ai/claude-code  →  then run `claude` once to log in');
  }
}

// 3. better-sqlite3 native binary
let sqliteOk = false;
try {
  require('better-sqlite3');
  sqliteOk = true;
  check('better-sqlite3 (compiled native binding)', true);
} catch (e) {
  check('better-sqlite3', false, 'run `npm install` first');
}

// 4. Optional: Ollama (for shadow critic, file-RAG, screen-RAG embeddings)
let ollamaOk = false;
try {
  const http = require('http');
  const req = require('child_process').spawnSync('curl', ['-s', '--max-time', '2', 'http://127.0.0.1:11434/api/tags'], { encoding: 'utf8' });
  if (req.status === 0 && req.stdout.includes('models')) {
    ollamaOk = true;
    check('Ollama (optional — enables shadow critic, file-RAG, screen-RAG)', true);
  } else throw new Error('not running');
} catch {
  console.log(`  ${c.yellow('○')} Ollama not detected ${c.dim('(optional — install from ollama.com if you want local critic + RAG)')}`);
}

// 5. Generate config if absent
let cfg;
if (!fs.existsSync(CONFIG_PATH)) {
  const secret = 'pv-' + crypto.randomBytes(24).toString('base64url');
  cfg = {
    port: 18789,
    host: '127.0.0.1',
    secret,
    dataDir: './data',
    claudeBin: claudeBin || 'claude',
    ollamaHost: 'http://127.0.0.1:11434',
    enableScreenRag: false,    // opt-in: needs Windows + scheduled task
    enableFileRag:   ollamaOk, // auto-on if Ollama present
    enableCritic:    ollamaOk,
    criticModel: 'qwen2.5:7b-instruct',  // safe default — most installations have it
    enableTerminal: true,
    enableWebTools: true,
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  console.log(`  ${c.green('✓')} Generated config.json with random auth secret`);
} else {
  cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  console.log(`  ${c.green('✓')} config.json already exists (left untouched)`);
}

// 6. Data dir
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
check('data/ directory', true);

// 7. Final report
console.log('');
if (!allOk) {
  console.log(c.red('  ✗ Setup blocked. Fix the above and re-run.'));
  process.exit(1);
}

const url = `http://${cfg.host}:${cfg.port}/?k=${cfg.secret}`;
console.log(c.bold('  Ready.\n'));
console.log('  Start the server:');
console.log(c.cyan('    node server.js\n'));
console.log('  Then open:');
console.log(c.cyan('    ' + url) + '\n');
console.log(c.dim('  (Bookmark that URL — the ?k= param is your private auth secret.)\n'));

if (!ollamaOk) {
  console.log(c.dim('  Tip: install Ollama (ollama.com) + run:'));
  console.log(c.dim(`    ollama pull ${cfg.criticModel}`));
  console.log(c.dim(`    ollama pull nomic-embed-text`));
  console.log(c.dim('  …to enable the shadow critic and file-RAG features.\n'));
}
