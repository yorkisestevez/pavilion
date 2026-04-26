'use strict';

/**
 * shell-sessions.js — Persistent PowerShell sessions per chatId.
 *
 * Each chatId gets one long-running powershell.exe in cwd. Commands are sent
 * via stdin and bounded by a unique sentinel marker so we know exactly when
 * a command's output ends and what its exit code was.
 *
 * Session state (cd, env vars, defined vars) persists across commands within
 * a slot. Different lanes (chatIds) get isolated shells.
 *
 * Idle slots evicted after IDLE_MS. Pool capped at MAX_SLOTS.
 *
 * Tool calls onProgress({type, content}) for streaming SSE plumbing:
 *   {type:'stdout', content:'...chunk...'}
 *   {type:'stderr', content:'...chunk...'}
 *   {type:'exit',   content: <code>}
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const OPENCLAW_DIR = process.env.PAVILION_DIR || process.env.OPENCLAW_DIR || path.resolve(__dirname, '..');
const IDLE_MS = parseInt(process.env.SHELL_IDLE_MS || String(20 * 60 * 1000), 10);
const MAX_SLOTS = parseInt(process.env.SHELL_MAX_SLOTS || '6', 10);
const COMMAND_TIMEOUT_MS = parseInt(process.env.SHELL_CMD_TIMEOUT_MS || String(5 * 60 * 1000), 10);

// chatId → Slot
const slots = new Map();

function powerShellPath() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return sysRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
}

function evict(reason) {
  const now = Date.now();
  for (const [id, slot] of slots.entries()) {
    if (slot.busy) continue;
    if (now - slot.lastUsed > IDLE_MS) closeSlot(id, reason || 'idle');
  }
}
setInterval(() => evict('idle'), 60_000).unref?.();

function closeSlot(chatId, reason) {
  const slot = slots.get(chatId);
  if (!slot) return;
  try { slot.proc.stdin.end(); } catch {}
  try { slot.proc.kill(); } catch {}
  slots.delete(chatId);
}

function enforceMax() {
  while (slots.size > MAX_SLOTS) {
    let oldest = null;
    for (const [id, s] of slots.entries()) {
      if (s.busy) continue;
      if (!oldest || s.lastUsed < oldest.s.lastUsed) oldest = { id, s };
    }
    if (!oldest) return;
    closeSlot(oldest.id, 'pool-max');
  }
}

function spawnSlot(chatId, cwd) {
  const proc = spawn(powerShellPath(),
    ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', '-'],
    { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

  const slot = {
    proc, chatId, cwd,
    lastUsed: Date.now(),
    busy: false,
    stdoutBuf: '',
    stderrBuf: '',
    onProgress: null,
    onDone: null,
    sentinel: null,
    timer: null,
  };

  proc.stdout.on('data', (chunk) => {
    const txt = chunk.toString('utf8');
    slot.stdoutBuf += txt;
    if (slot.sentinel) {
      // Look for the sentinel line: ==SENTINEL_<rand>==<exitcode>==
      // Exit code may be empty (PS builtins don't set $LASTEXITCODE)
      const re = new RegExp(`==SENTINEL_${slot.sentinel}==(-?\\d*)==`);
      const m = slot.stdoutBuf.match(re);
      if (m) {
        const before = slot.stdoutBuf.slice(0, m.index);
        const exitCode = m[1] === '' ? 0 : parseInt(m[1], 10);
        slot.stdoutBuf = slot.stdoutBuf.slice(m.index + m[0].length);
        // Stream remaining stdout chunk before sentinel
        if (before && slot.onProgress) slot.onProgress({ type: 'stdout', content: before });
        if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
        const onDone = slot.onDone;
        slot.busy = false;
        slot.sentinel = null;
        slot.onProgress = null;
        slot.onDone = null;
        if (onDone) onDone({ exitCode });
        return;
      }
      // No sentinel yet — flush stdout so far (split on newlines for natural chunks)
      const lastNl = slot.stdoutBuf.lastIndexOf('\n');
      if (lastNl > 0 && slot.onProgress) {
        const chunk = slot.stdoutBuf.slice(0, lastNl + 1);
        slot.stdoutBuf = slot.stdoutBuf.slice(lastNl + 1);
        slot.onProgress({ type: 'stdout', content: chunk });
      }
    }
  });
  proc.stderr.on('data', (chunk) => {
    const txt = chunk.toString('utf8');
    slot.stderrBuf += txt;
    if (slot.onProgress) slot.onProgress({ type: 'stderr', content: txt });
  });
  proc.on('exit', (code) => {
    if (slot.onDone) {
      slot.onDone({ exitCode: code ?? -1, error: 'shell process exited' });
    }
    slots.delete(chatId);
  });
  proc.on('error', (err) => {
    if (slot.onDone) slot.onDone({ exitCode: -1, error: err.message });
    slots.delete(chatId);
  });

  slots.set(chatId, slot);
  enforceMax();
  return slot;
}

/**
 * Run a command in the chatId's persistent shell. Returns final exit code
 * via promise. onProgress is called with stdout/stderr chunks as they arrive.
 */
async function runCommand(chatId, cmd, opts = {}) {
  const { cwd = OPENCLAW_DIR, onProgress = null, timeoutMs = COMMAND_TIMEOUT_MS } = opts;

  let slot = slots.get(chatId);
  if (slot && slot.cwd !== cwd) { closeSlot(chatId, 'cwd-change'); slot = null; }
  if (!slot) slot = spawnSlot(chatId, cwd);

  if (slot.busy) {
    return { exitCode: -1, error: 'shell busy with prior command' };
  }
  slot.busy = true;
  slot.lastUsed = Date.now();
  slot.onProgress = onProgress;
  slot.sentinel = Math.random().toString(36).slice(2, 10).toUpperCase();

  return new Promise((resolve) => {
    slot.onDone = resolve;
    slot.timer = setTimeout(() => {
      // Timeout: kill the slot to interrupt the running command
      if (slot.busy) {
        closeSlot(chatId, 'timeout');
        resolve({ exitCode: -1, error: `command timeout after ${Math.round(timeoutMs / 1000)}s` });
      }
    }, timeoutMs);

    // Wrap the user command so we can detect end-of-output + capture exit code
    // Use `try { <cmd> } catch { Write-Host $_ -ForegroundColor Red }` so PS errors
    // don't kill the shell. $LASTEXITCODE applies to native exes; $? to PS errors.
    const wrapped = `${cmd}\nWrite-Host ""\nWrite-Host "==SENTINEL_${slot.sentinel}==$($LASTEXITCODE)==" -NoNewline\nWrite-Host ""\n`;
    try {
      slot.proc.stdin.write(wrapped);
    } catch (err) {
      slot.busy = false;
      if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
      resolve({ exitCode: -1, error: 'stdin write failed: ' + err.message });
    }
  });
}

function stats() {
  return {
    active: slots.size,
    max: MAX_SLOTS,
    slots: [...slots.entries()].map(([id, s]) => ({
      chatId: id, cwd: s.cwd, idleSec: Math.round((Date.now() - s.lastUsed) / 1000), busy: s.busy,
    })),
  };
}
function closeAll() { for (const id of [...slots.keys()]) closeSlot(id, 'shutdown'); }
process.on('exit', closeAll);
process.on('SIGINT', closeAll);
process.on('SIGTERM', closeAll);

// ── Danger-pattern scan (mirrors edit-guard) ────────────────────────────
const DANGER_PATTERNS = [
  { re: /\brm\s+-rf?\s+/i, why: 'rm -rf', requireConfirm: true },
  { re: /\bRemove-Item\s+.*-Recurse.*-Force/i, why: 'Remove-Item -Recurse -Force', requireConfirm: true },
  { re: /\bgit\s+(reset\s+--hard|push\s+(--force|-f)|clean\s+-f|checkout\s+--|branch\s+-D)/i, why: 'destructive git', requireConfirm: true },
  { re: /\b(DROP\s+(TABLE|DATABASE)|TRUNCATE)\b/i, why: 'destructive SQL', requireConfirm: true },
  { re: /\b(taskkill|Stop-Process)\s+.*\/F/i, why: 'force-kill', requireConfirm: true },
  { re: /\bnpm\s+publish\b/i, why: 'npm publish', requireConfirm: true },
  { re: /\bdocker\s+system\s+prune\s+-a/i, why: 'docker prune -a', requireConfirm: true },
  { re: /\bmkfs\b|\bdd\s+if=/i, why: 'disk format/dd', requireConfirm: true },
  { re: /sk_live_|ghp_|AKIA[0-9A-Z]{16}|password\s*=/i, why: 'credential in command', requireConfirm: true },
];

function scanCommand(cmd) {
  for (const p of DANGER_PATTERNS) {
    if (p.re.test(cmd)) return { danger: true, why: p.why };
  }
  return { danger: false };
}

module.exports = { runCommand, stats, closeAll, closeSlot, scanCommand };

// CLI for quick testing
if (require.main === module) {
  const cmd = process.argv.slice(2).join(' ');
  if (!cmd) { console.log('Usage: node shell-sessions.js "<command>"'); process.exit(1); }
  const danger = scanCommand(cmd);
  if (danger.danger) console.log(`⚠ DANGER: ${danger.why}`);
  runCommand('cli-test', cmd, {
    cwd: process.cwd(),
    onProgress: (e) => process[e.type === 'stderr' ? 'stderr' : 'stdout'].write(e.content),
  }).then(r => {
    console.log('\n--- exit:', r.exitCode, r.error || '');
    closeAll();
  });
}
