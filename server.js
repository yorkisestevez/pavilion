#!/usr/bin/env node
'use strict';

/**
 * Pavilion server — minimal HTTP server that wraps Claude Code CLI.
 *
 * Starts on http://127.0.0.1:18789 by default. Auth via shared secret in
 * config.json (passed as ?k=... or X-Chat-Key header).
 *
 * Run: node server.js
 *      (after `node setup.js` has generated config.json)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
process.env.PAVILION_DIR = ROOT;
process.env.PAVILION_DATA = path.join(ROOT, 'data');

if (!fs.existsSync(CONFIG_PATH)) {
  console.error('No config.json found. Run `node setup.js` first.');
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

// Lazy require so missing optional deps don't crash on boot
const lazy = (name) => { let m; return () => (m = m || require('./lib/' + name)); };
const executor = lazy('claude-code-executor');
const pool = lazy('claude-pool');
const shell = lazy('shell-sessions');
const cost = lazy('cost-meter');
const feedback = lazy('turn-feedback');
const web = lazy('web-fetcher');

// ── helpers ──────────────────────────────────────────────────────────────
function readBody(req, max = 25_000_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > max) { req.destroy(); reject(new Error('body too large')); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function authOk(req) {
  const url = new URL(req.url, 'http://x');
  if (url.searchParams.get('k') === cfg.secret) return true;
  if (req.headers['x-chat-key'] === cfg.secret) return true;
  if ((req.headers.cookie || '').split(';').some(c => c.trim() === `ck=${cfg.secret}`)) return true;
  return false;
}

// ── server ───────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  // Public health
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true, version: '0.1.0' });

  // Auth (everything else)
  if (!authOk(req)) return sendJson(res, 401, { error: 'auth required (?k=<secret>)' });

  // Set auth cookie on first valid hit
  const setCookie = req.headers.cookie?.includes(`ck=${cfg.secret}`) ? null : `ck=${cfg.secret}; Path=/; Max-Age=31536000; SameSite=Strict`;

  // ── Static (chat.html) ─────────────────────────────────────────────────
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    try {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'chat.html'));
      const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
      if (setCookie) headers['Set-Cookie'] = setCookie;
      res.writeHead(200, headers); return res.end(html);
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // ── /api/chat — main SSE chat stream ────────────────────────────────────
  if (url.pathname === '/api/chat' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      const { chatId = 'default', prompt, model, agent, effort, permissionMode, addDirs, appendSystemPrompt, images, allowedTools, mcpConfig, cwd } = body;
      if (!prompt) return sendJson(res, 400, { error: 'prompt required' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const emit = (ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
      const keepalive = setInterval(() => { try { res.write(`: keep ${Date.now()}\n\n`); } catch {} }, 10000);
      let clientGone = false; req.on('close', () => { clientGone = true; clearInterval(keepalive); });

      const r = await pool().runTurn(chatId, prompt, {
        cwd: cwd || ROOT,
        timeoutMs: 15 * 60 * 1000,
        model, agent, effort, permissionMode, appendSystemPrompt, addDirs,
        allowedTools, mcpConfig, images,
        onProgress: (evt) => { if (!clientGone) emit('delta', evt); },
      });
      if (!clientGone) emit('done', { output: r.output, success: r.success, durationMs: r.durationMs, source: r.source });
      clearInterval(keepalive);
      try { res.end(); } catch {}
    } catch (e) {
      try { sendJson(res, 500, { error: e.message }); } catch {}
    }
    return;
  }

  // ── /api/new/:chatId — clear session ───────────────────────────────────
  if (url.pathname.startsWith('/api/new/') && req.method === 'POST') {
    const chatId = decodeURIComponent(url.pathname.slice('/api/new/'.length));
    try { pool().closeSlot(chatId, 'manual'); } catch {}
    try { executor().clearSession(chatId); } catch {}
    return sendJson(res, 200, { ok: true });
  }

  // ── /api/status/:chatId ────────────────────────────────────────────────
  if (url.pathname.startsWith('/api/status/') && req.method === 'GET') {
    const chatId = decodeURIComponent(url.pathname.slice('/api/status/'.length));
    try { return sendJson(res, 200, executor().getSessionStatus(chatId)); }
    catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // ── /api/cost ──────────────────────────────────────────────────────────
  if (url.pathname === '/api/cost' && req.method === 'GET') {
    try {
      delete require.cache[require.resolve('./lib/cost-meter')];
      return sendJson(res, 200, require('./lib/cost-meter').summary());
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // ── /api/upload ────────────────────────────────────────────────────────
  if (url.pathname === '/api/upload' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req));
      const { filename, dataBase64, mimeType } = body;
      if (!filename || !dataBase64) return sendJson(res, 400, { error: 'filename + dataBase64 required' });
      const safe = String(filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const uploadsDir = path.join(ROOT, 'data', 'uploads');
      fs.mkdirSync(uploadsDir, { recursive: true });
      const outPath = path.join(uploadsDir, `${stamp}_${safe}`);
      const buf = Buffer.from(dataBase64, 'base64');
      fs.writeFileSync(outPath, buf);
      return sendJson(res, 200, { ok: true, path: outPath, size: buf.length, mimeType });
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // ── /api/file ──────────────────────────────────────────────────────────
  if (url.pathname === '/api/file' && req.method === 'GET') {
    const p = url.searchParams.get('p') || '';
    const abs = path.resolve(p);
    const allowed = [path.join(ROOT, 'data')];
    if (!allowed.some(r => abs.startsWith(r))) return sendJson(res, 403, { error: 'forbidden' });
    try {
      const stat = fs.statSync(abs);
      const ext = path.extname(abs).toLowerCase();
      const ct = { '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.pdf':'application/pdf','.txt':'text/plain' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': stat.size, 'Cache-Control': 'private, max-age=3600' });
      return fs.createReadStream(abs).pipe(res);
    } catch (e) { return sendJson(res, 404, { error: e.message }); }
  }

  // ── /api/feedback ──────────────────────────────────────────────────────
  if (url.pathname === '/api/feedback' && req.method === 'POST') {
    try { return sendJson(res, 200, { ok: true, row: feedback().record(JSON.parse(await readBody(req))) }); }
    catch (e) { return sendJson(res, 500, { error: e.message }); }
  }
  if (url.pathname === '/api/feedback/stats' && req.method === 'GET') {
    try {
      const filter = {};
      ['skill', 'project', 'lane'].forEach(k => { if (url.searchParams.get(k)) filter[k] = url.searchParams.get(k); });
      return sendJson(res, 200, feedback().stats(filter));
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // ── /api/web — search / fetch / research ───────────────────────────────
  if (url.pathname === '/api/web' && req.method === 'POST' && cfg.enableWebTools) {
    try {
      const body = JSON.parse(await readBody(req));
      const { action, target, opts } = body;
      const wf = web();
      let out;
      if (action === 'search') out = await wf.search(target);
      else if (action === 'research') out = await wf.research(target, { topN: (opts && opts.topN) || 3 });
      else out = await wf.fetchUrl(target, opts || {});
      return sendJson(res, 200, out);
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // ── /api/terminal — persistent shell SSE ───────────────────────────────
  if (url.pathname === '/api/terminal' && req.method === 'POST' && cfg.enableTerminal) {
    try {
      const body = JSON.parse(await readBody(req));
      const { chatId, cmd, cwd, confirmDanger } = body;
      if (!chatId || cmd == null) return sendJson(res, 400, { error: 'chatId + cmd required' });
      const sh = shell();
      const danger = sh.scanCommand(cmd);
      if (danger.danger && !confirmDanger) return sendJson(res, 400, { error: `danger:${danger.why}`, danger });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const emit = (ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
      const ka = setInterval(() => { try { res.write(`: keep\n\n`); } catch {} }, 10000);
      req.on('close', () => clearInterval(ka));
      emit('start', { cmd });
      try {
        const r = await sh.runCommand(String(chatId), cmd, { cwd, onProgress: (e) => emit('chunk', e) });
        emit('done', { exitCode: r.exitCode });
      } catch (e) { emit('error', { message: e.message }); }
      clearInterval(ka); try { res.end(); } catch {}
    } catch (e) { try { sendJson(res, 500, { error: e.message }); } catch {} }
    return;
  }

  // ── /api/critique — Ollama shadow critic ───────────────────────────────
  if (url.pathname === '/api/critique' && req.method === 'POST' && cfg.enableCritic) {
    try {
      const body = JSON.parse(await readBody(req));
      const { prompt, response } = body;
      if (!response) return sendJson(res, 400, { error: 'response required' });
      const sysPrompt = 'You are a brutally honest reviewer. Read the user prompt and assistant response. Reply with ONE LINE in this exact format:\n\nSCORE: <1-10> | <one-sentence verdict>\n\nWhere score: 9-10 great, 7-8 solid, 5-6 mixed, 3-4 weak, 1-2 wrong. Verdict ≤ 18 words. No preamble.';
      const userPrompt = `User asked:\n${(prompt || '').slice(0, 1500)}\n\nAssistant replied:\n${response.slice(0, 4000)}\n\nYour critique:`;
      const ollamaBody = JSON.stringify({
        model: cfg.criticModel, stream: false,
        prompt: sysPrompt + '\n\n' + userPrompt,
        options: { num_predict: 80, temperature: 0.4 },
      });
      const u = new URL(cfg.ollamaHost + '/api/generate');
      const text = await new Promise((resolve, reject) => {
        const r = http.request({
          method: 'POST', host: u.hostname, port: u.port || 11434, path: u.pathname,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(ollamaBody) },
          timeout: 12000,
        }, (rr) => { let d = ''; rr.on('data', c => d += c); rr.on('end', () => resolve(d)); });
        r.on('error', reject); r.on('timeout', () => { r.destroy(); reject(new Error('ollama timeout')); });
        r.write(ollamaBody); r.end();
      });
      const out = JSON.parse(text);
      const m = (out.response || '').match(/SCORE:\s*(\d+)\s*\|\s*(.+)/i);
      if (m) return sendJson(res, 200, { score: parseInt(m[1], 10), verdict: m[2].trim().slice(0, 200) });
      return sendJson(res, 200, { score: null, verdict: (out.response || '').slice(0, 200) });
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  // 404
  sendJson(res, 404, { error: 'not found', path: url.pathname });
});

server.listen(cfg.port, cfg.host, () => {
  const url = `http://${cfg.host}:${cfg.port}/?k=${cfg.secret}`;
  console.log(`\n  Pavilion v0.1 listening on http://${cfg.host}:${cfg.port}`);
  console.log(`  → open: ${url}\n`);
});

process.on('uncaughtException', (e) => console.error('uncaught:', e.message));
process.on('unhandledRejection', (e) => console.error('unhandled:', e && e.message));
