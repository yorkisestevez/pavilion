'use strict';

/**
 * claude-pool.js — Persistent Claude process pool.
 *
 * Instead of spawning `claude --print` fresh each turn (cold-start 1.5s+),
 * we keep one `claude` process per chatId alive in stream-json mode.
 * Subsequent turns stream input via stdin and get stream-json output back.
 *
 * Idle processes are evicted after POOL_IDLE_MS (default 10 min). Total pool
 * capped at POOL_MAX (default 4) — oldest evicted on overflow.
 *
 * Concurrency: one turn at a time per chatId (serialized). Different chatIds
 * can run in parallel.
 *
 * Claude Code stream-json bidirectional protocol:
 *   Input  (stdin):  {"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]}}\n
 *   Output (stdout): {"type":"system"|"assistant"|"user"|"result", ...}\n
 *
 * The `result` event marks end-of-turn; process stays alive awaiting next turn.
 *
 * Compat: if the pool path fails, caller falls back to the one-shot executor.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const OPENCLAW_DIR = process.env.PAVILION_DIR || process.env.OPENCLAW_DIR || path.resolve(__dirname, '..');
const POOL_MAX = parseInt(process.env.CLAUDE_POOL_MAX || '4', 10);
const POOL_IDLE_MS = parseInt(process.env.CLAUDE_POOL_IDLE_MS || String(10 * 60 * 1000), 10);
const TURN_TIMEOUT_MS = parseInt(process.env.CLAUDE_TURN_TIMEOUT_MS || String(15 * 60 * 1000), 10);

const SESSION_DIR = path.join(OPENCLAW_DIR, 'data', 'claude-sessions');
try { fs.mkdirSync(SESSION_DIR, { recursive: true }); } catch {}

// ── state ─────────────────────────────────────────────────────────────
// slots: Map<chatId, Slot>
// Slot = {
//   proc, cwd, sessionId, lastUsed, lock: Promise,
//   stdoutBuf, stderrBuf, turnResolver, streamHandler
// }
const slots = new Map();

// Stable hash of pool-affecting options. When this changes between turns
// the slot must be respawned because the underlying claude process was
// started with different flags.
function optsFingerprint(o = {}) {
  return JSON.stringify({
    model: o.model || null,
    agent: o.agent || null,
    effort: o.effort || null,
    permissionMode: o.permissionMode || null,
    fallbackModel: o.fallbackModel || null,
    appendSystemPrompt: o.appendSystemPrompt || null,
    allowedTools: o.allowedTools || null,
    disallowedTools: o.disallowedTools || null,
    mcpConfig: o.mcpConfig || null,
    addDirs: Array.isArray(o.addDirs) ? [...o.addDirs].sort() : null,
  });
}

function getClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const candidates = [
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'claude.cmd'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'claude'),
    '/usr/local/bin/claude',
    path.join(os.homedir(), '.npm-global', 'bin', 'claude'),
    'claude.cmd',
    'claude',
  ];
  for (const c of candidates) {
    try { require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& "${c}" --version`], { timeout: 5000, stdio: 'pipe' }); return c; } catch {}
  }
  return null;
}
let _bin = null;
function claudeBin() { if (!_bin) _bin = getClaudeBin(); return _bin; }

// ── session persistence helpers (mirror claude-code-executor) ────────
function sessionFile(chatId) { return path.join(SESSION_DIR, `${chatId}.json`); }
function readSession(chatId) {
  try { return JSON.parse(fs.readFileSync(sessionFile(chatId), 'utf8')); } catch { return null; }
}
function saveSessionId(chatId, sessionId) {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    const prev = readSession(chatId);
    const turns = prev && prev.sessionId === sessionId ? (prev.turns || 0) + 1 : 1;
    fs.writeFileSync(sessionFile(chatId), JSON.stringify({ sessionId, updatedAt: Date.now(), turns }));
  } catch {}
}

// ── eviction ──────────────────────────────────────────────────────────
function evictIdle() {
  const now = Date.now();
  for (const [chatId, slot] of slots.entries()) {
    if (now - slot.lastUsed > POOL_IDLE_MS && !slot.turnResolver) closeSlot(chatId, 'idle');
  }
}
setInterval(evictIdle, 60_000).unref?.();

function closeSlot(chatId, reason) {
  const slot = slots.get(chatId);
  if (!slot) return;
  try { slot.proc.stdin.end(); } catch {}
  try { slot.proc.kill(); } catch {}
  slots.delete(chatId);
  // console.log(`[pool] evicted ${chatId} (${reason})`);
}

function enforceMax() {
  while (slots.size > POOL_MAX) {
    // evict oldest
    let oldest = null;
    for (const [id, s] of slots.entries()) {
      if (s.turnResolver) continue; // busy, skip
      if (!oldest || s.lastUsed < oldest.s.lastUsed) oldest = { id, s };
    }
    if (!oldest) return; // all busy, can't evict
    closeSlot(oldest.id, 'pool-max');
  }
}

// ── slot lifecycle ────────────────────────────────────────────────────
function spawnSlot(chatId, cwd, opts = {}) {
  const bin = claudeBin();
  if (!bin) throw new Error('claude CLI not found');
  const resume = readSession(chatId);
  const resumeFlag = resume && Date.now() - resume.updatedAt < 2 * 60 * 60 * 1000
    ? ['--resume', resume.sessionId]
    : [];
  const args = [
    '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  else args.push('--dangerously-skip-permissions');
  if (opts.model) args.push('--model', opts.model);
  if (opts.fallbackModel) args.push('--fallback-model', opts.fallbackModel);
  if (opts.agent) args.push('--agent', opts.agent);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.appendSystemPrompt) args.push('--append-system-prompt', opts.appendSystemPrompt);
  if (Array.isArray(opts.allowedTools) && opts.allowedTools.length) args.push('--allowedTools', ...opts.allowedTools);
  if (Array.isArray(opts.disallowedTools) && opts.disallowedTools.length) args.push('--disallowedTools', ...opts.disallowedTools);
  if (opts.mcpConfig) args.push('--mcp-config', opts.mcpConfig);
  if (Array.isArray(opts.addDirs)) for (const d of opts.addDirs) args.push('--add-dir', d);
  args.push(...resumeFlag);
  // Use the .cmd wrapper via PowerShell -Command only when the bin ends in .cmd
  // Otherwise run direct (works for raw "claude" or .exe resolution).
  const psScript = `& "${bin}" ${args.map(a => /[\s]/.test(a) ? `"${a}"` : a).join(' ')}`;
  // Windows spawn resolves the exe from the PARENT'S PATH. When launched from
  // Git Bash, that PATH doesn't include System32, so 'powershell.exe' ENOENTs.
  // Use the absolute path via %SystemRoot% which is always set on Windows.
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const POWERSHELL = sysRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const proc = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    cwd,
    env: { ...process.env, CLAUDE_CODE_HEADLESS: '1' },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const slot = {
    proc, cwd, chatId,
    sessionId: resume ? resume.sessionId : null,
    lastUsed: Date.now(),
    lock: Promise.resolve(),
    stdoutBuf: '',
    turnResolver: null,
    streamHandler: null,
    streamedText: '',
    sawToolUse: false,
    aborted: false,
    procDied: false,
    exitReason: null,
    optsFingerprint: optsFingerprint(opts),
  };

  proc.stdout.on('data', (chunk) => {
    slot.stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = slot.stdoutBuf.indexOf('\n')) !== -1) {
      const line = slot.stdoutBuf.slice(0, nl).trim();
      slot.stdoutBuf = slot.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let evt; try { evt = JSON.parse(line); } catch { continue; }
      handleEvent(slot, evt);
    }
  });
  proc.stderr.on('data', (c) => {
    // keep stderr small, log obvious errors
    const s = c.toString('utf8');
    if (/error|fatal|permission|rate.?limit/i.test(s)) console.error('[pool stderr]', s.slice(0, 300));
  });
  proc.on('exit', (code) => {
    slot.procDied = true;
    slot.exitReason = `exited ${code}`;
    if (slot.turnResolver) slot.turnResolver.resolve({
      output: slot.streamedText || '[pool process exited]',
      success: false,
      durationMs: Date.now() - slot.turnResolver.startedAt,
      source: 'claude-pool-died',
    });
    slots.delete(chatId);
  });
  proc.on('error', (err) => {
    slot.procDied = true;
    slot.exitReason = err.message;
    if (slot.turnResolver) slot.turnResolver.resolve({
      output: `[pool spawn error: ${err.message}]`,
      success: false,
      durationMs: 0,
      source: 'claude-pool-error',
    });
    slots.delete(chatId);
  });

  slots.set(chatId, slot);
  enforceMax();
  return slot;
}

function handleEvent(slot, evt) {
  const t = evt.type;
  const onP = slot.streamHandler;
  if (t === 'system') {
    if (evt.session_id) {
      slot.sessionId = evt.session_id;
      saveSessionId(slot.chatId, evt.session_id);
    }
    if (evt.subtype === 'init' && onP) {
      onP({ type: 'system', sessionId: evt.session_id, model: evt.model, cwd: evt.cwd, tools: evt.tools, subtype: 'init' });
    }
  } else if (t === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
    for (const c of evt.message.content) {
      if (c.type === 'text' && c.text) {
        slot.streamedText += c.text;
        if (onP) onP({ type: 'text', content: c.text });
      } else if (c.type === 'tool_use') {
        slot.sawToolUse = true;
        if (onP) onP({ type: 'tool_use', id: c.id, name: c.name, input: c.input, content: c.name });
      } else if (c.type === 'thinking' && c.thinking) {
        if (onP) onP({ type: 'thinking', content: c.thinking });
      }
    }
  } else if (t === 'user' && evt.message && Array.isArray(evt.message.content)) {
    for (const c of evt.message.content) {
      if (c.type === 'tool_result') {
        const raw = typeof c.content === 'string'
          ? c.content
          : (Array.isArray(c.content) ? c.content.map(p => p.text || '').join('') : '');
        if (onP) onP({ type: 'tool_result', toolUseId: c.tool_use_id, isError: !!c.is_error, content: raw });
      }
    }
  } else if (t === 'result') {
    if (evt.session_id) {
      slot.sessionId = evt.session_id;
      saveSessionId(slot.chatId, evt.session_id);
    }
    if (slot.turnResolver) {
      const output = slot.streamedText.trim() || evt.result || '[no output]';
      slot.turnResolver.resolve({
        output,
        success: !evt.is_error,
        durationMs: Date.now() - slot.turnResolver.startedAt,
        source: 'claude-pool',
        sessionId: slot.sessionId,
        sawToolUse: slot.sawToolUse,
      });
      slot.turnResolver = null;
      slot.streamedText = '';
      slot.sawToolUse = false;
      slot.streamHandler = null;
    }
  }
}

// ── public API ────────────────────────────────────────────────────────

/**
 * Run a turn through the persistent slot for chatId. If no slot exists,
 * spawns one. Serialized per chatId.
 */
async function runTurn(chatId, prompt, opts = {}) {
  const { cwd = OPENCLAW_DIR, onProgress, timeoutMs = TURN_TIMEOUT_MS } = opts;

  // Serialize: wait for any prior turn on this slot to finish
  const prior = slots.get(chatId)?.lock || Promise.resolve();
  let unlock;
  const gate = new Promise(r => unlock = r);
  // Install the next lock BEFORE doing work so subsequent callers queue
  const priorSlot = slots.get(chatId);
  if (priorSlot) priorSlot.lock = prior.then(() => gate);
  await prior;

  try {
    let slot = slots.get(chatId);
    const fp = optsFingerprint(opts);
    // Respawn if dead, cwd mismatch, or core flags changed (model/agent/effort/etc.)
    if (!slot || slot.procDied || slot.cwd !== cwd || slot.optsFingerprint !== fp) {
      if (slot) closeSlot(chatId, slot.cwd !== cwd ? 'cwd-change' : 'opts-change');
      slot = spawnSlot(chatId, cwd, opts);
    }

    // Install handler for this turn
    slot.streamHandler = onProgress || null;
    slot.lastUsed = Date.now();

    // Turn timeout
    const result = await new Promise((resolve) => {
      slot.turnResolver = { resolve, startedAt: Date.now() };
      const t = setTimeout(() => {
        if (slot.turnResolver) {
          slot.turnResolver.resolve({
            output: slot.streamedText + '\n[pool turn timeout]',
            success: false,
            durationMs: timeoutMs,
            source: 'claude-pool-timeout',
          });
          slot.turnResolver = null;
          closeSlot(chatId, 'turn-timeout');
        }
      }, timeoutMs);
      // Send user message — text + optional image content blocks (native vision)
      const content = [{ type: 'text', text: prompt }];
      if (Array.isArray(opts.images) && opts.images.length) {
        for (const img of opts.images) {
          try {
            const data = require('fs').readFileSync(img.path).toString('base64');
            content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType || 'image/png', data } });
          } catch (e) { /* skip unreadable */ }
        }
      }
      const msg = JSON.stringify({
        type: 'user',
        message: { role: 'user', content },
      }) + '\n';
      try { slot.proc.stdin.write(msg); }
      catch (err) {
        clearTimeout(t);
        slot.turnResolver = null;
        resolve({ output: `[pool stdin write failed: ${err.message}]`, success: false, durationMs: 0, source: 'claude-pool-error' });
      }
      // Cleanup timeout when done
      const origResolve = slot.turnResolver?.resolve;
      if (origResolve) {
        slot.turnResolver.resolve = (r) => { clearTimeout(t); origResolve(r); };
      }
    });

    return result;
  } finally {
    unlock && unlock();
  }
}

function stats() {
  return {
    active: slots.size,
    max: POOL_MAX,
    slots: [...slots.entries()].map(([id, s]) => ({
      chatId: id,
      cwd: s.cwd,
      sessionId: s.sessionId,
      idleSec: Math.round((Date.now() - s.lastUsed) / 1000),
      busy: !!s.turnResolver,
      dead: s.procDied,
    })),
  };
}

function closeAll() {
  for (const id of [...slots.keys()]) closeSlot(id, 'shutdown');
}

// Shutdown handler
process.on('SIGINT', closeAll);
process.on('SIGTERM', closeAll);
process.on('exit', closeAll);

module.exports = { runTurn, stats, closeAll, closeSlot };

// CLI diag
if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'stats') console.log(JSON.stringify(stats(), null, 2));
  else console.log('Usage: node claude-pool.js stats');
}
