'use strict';

/**
 * claude-code-executor.js — Shells out to `claude -p` CLI.
 * Bridges Pavilion's chat server and your local Claude Code install.
 */

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
// Optional deps: log to local jsonl if present, no-op otherwise (kept for upstream compat).
let logEntry = () => {};
let logApiCall = () => {};
try { ({ logEntry } = require('./shared-context')); } catch {}
try { ({ logApiCall } = require('./api-usage-logger')); } catch {}

const OPENCLAW_DIR = process.env.PAVILION_DIR || process.env.OPENCLAW_DIR || require('path').resolve(__dirname, '..');
const MAX_PROMPT_LENGTH = 12000;
const DEFAULT_TIMEOUT = 600000; // 10 min per task
const DEFAULT_MAX_BUDGET_USD = parseFloat(process.env.CLAUDE_MAX_BUDGET_USD || '5');
const SESSION_DIR = path.join(OPENCLAW_DIR, 'data', 'claude-sessions');
try { fs.mkdirSync(SESSION_DIR, { recursive: true }); } catch {}
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;   // 2h idle → drop
const SESSION_TURN_CAP = 25;                   // auto-rotate before context bloats

function sessionFile(chatId) {
  return path.join(SESSION_DIR, `${chatId}.json`);
}

function readSession(chatId) {
  try { return JSON.parse(fs.readFileSync(sessionFile(chatId), 'utf8')); } catch { return null; }
}

function getSessionId(chatId) {
  const s = readSession(chatId);
  if (!s) return null;
  if (Date.now() - s.updatedAt > SESSION_IDLE_MS) return null;
  if ((s.turns || 0) >= SESSION_TURN_CAP) return null;
  return s.sessionId;
}

function getSessionStatus(chatId) {
  const s = readSession(chatId);
  if (!s) return { active: false };
  const ageMin = Math.round((Date.now() - s.updatedAt) / 60000);
  const stale = Date.now() - s.updatedAt > SESSION_IDLE_MS;
  const capped = (s.turns || 0) >= SESSION_TURN_CAP;
  return { active: !stale && !capped, turns: s.turns || 0, cap: SESSION_TURN_CAP, ageMin, stale, capped };
}

function saveSessionId(chatId, sessionId) {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    const prev = readSession(chatId);
    const turns = prev && prev.sessionId === sessionId ? (prev.turns || 0) + 1 : 1;
    fs.writeFileSync(sessionFile(chatId), JSON.stringify({ sessionId, updatedAt: Date.now(), turns }));
  } catch (err) {
    console.error('[executor] saveSessionId failed:', err.message);
  }
}

function clearSession(chatId) {
  try { fs.unlinkSync(sessionFile(chatId)); } catch {}
}

// Find the claude CLI binary — checks npm global dir and PATH
function getClaudeBinary() {
  const { execFileSync } = require('child_process');
  const os = require('os');
  const path = require('path');
  // Allow explicit override via env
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
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& "${c}" --version`], { timeout: 5000, stdio: 'pipe' });
      return c;
    } catch {}
  }
  return null;
}

let _claudeBin = null;
function claudeBin() {
  if (!_claudeBin) _claudeBin = getClaudeBinary();
  return _claudeBin;
}

/**
 * Execute a task with Claude Code CLI.
 * @param {string} prompt — the task prompt
 * @param {object} opts
 * @param {string} opts.source — 'nightly' | 'manual' | 'queue'
 * @param {string} [opts.taskId] — for logging
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.cwd] — working directory for Claude Code
 * @returns {Promise<{ output: string, success: boolean, durationMs: number }>}
 */
async function executeWithClaude(prompt, opts = {}) {
  const {
    source = 'queue',
    taskId = '',
    timeoutMs = DEFAULT_TIMEOUT,
    cwd = OPENCLAW_DIR,
    chatId = null,
    maxBudgetUsd = DEFAULT_MAX_BUDGET_USD,
    onProgress = null,       // (evt) => void — called with {type,content} chunks when streaming
    addDirs = [],            // extra --add-dir paths for project-scoped work
    model = null,            // 'sonnet' | 'opus' | 'haiku' | full model id
    agent = null,            // built-in or plugin agent name (e.g. 'Explore', 'Plan')
    effort = null,           // 'low' | 'medium' | 'high' | 'max'
    permissionMode = null,   // 'acceptEdits' | 'auto' | 'bypassPermissions' | 'default' | 'dontAsk' | 'plan'
    appendSystemPrompt = null,
    fallbackModel = null,
    allowedTools = null,     // array of tool names
    disallowedTools = null,
    mcpConfig = null,        // path or JSON string of extra MCP servers
  } = opts;
  const bin = claudeBin();
  const useSession = chatId != null;
  const resumeId = useSession ? getSessionId(chatId) : null;
  const useStreaming = !!onProgress;

  if (!bin) {
    return {
      output: '⚠️ Claude Code CLI not found. Run: npm install -g @anthropic-ai/claude-code',
      success: false,
      durationMs: 0,
    };
  }

  const truncatedPrompt = prompt.slice(0, MAX_PROMPT_LENGTH);
  const startTime = Date.now();

  const os = require('os');
  const promptFile = path.join(os.tmpdir(), `pavilion-prompt-${Date.now()}.txt`);
  fs.writeFileSync(promptFile, truncatedPrompt, 'utf8');

  console.log(`[executor] Running Claude Code (stream=${useStreaming}) cwd=${cwd}: ${truncatedPrompt.slice(0, 80)}...`);

  return new Promise((resolve) => {
    const outFormat = useStreaming ? 'stream-json' : (useSession ? 'json' : 'text');
    const flags = [
      '--print',
      '--output-format', outFormat,
      '--max-budget-usd', String(maxBudgetUsd),
    ];
    // Permission mode: default to skip-all unless caller specified
    if (permissionMode) flags.push('--permission-mode', permissionMode);
    else flags.push('--dangerously-skip-permissions');

    if (useStreaming) {
      flags.push('--verbose');                 // required for stream-json
      flags.push('--include-partial-messages');
    }
    if (useSession && resumeId) { flags.push('--resume', resumeId); }
    if (model) flags.push('--model', model);
    if (fallbackModel) flags.push('--fallback-model', fallbackModel);
    if (agent) flags.push('--agent', agent);
    if (effort) flags.push('--effort', effort);
    if (appendSystemPrompt) flags.push('--append-system-prompt', appendSystemPrompt);
    if (Array.isArray(allowedTools) && allowedTools.length) flags.push('--allowedTools', ...allowedTools);
    if (Array.isArray(disallowedTools) && disallowedTools.length) flags.push('--disallowedTools', ...disallowedTools);
    if (mcpConfig) flags.push('--mcp-config', mcpConfig);
    for (const d of addDirs) { flags.push('--add-dir', d); }

    // PowerShell: stream prompt via stdin, claude emits stream-json on stdout.
    const flagStr = flags.map(f => /[\s]/.test(f) ? `"${f}"` : f).join(' ');
    const psScript = `Get-Content -Raw -LiteralPath "${promptFile}" | & "${bin}" ${flagStr}`;
    const args = ['-NoProfile', '-NonInteractive', '-Command', psScript];

    const proc = spawn('powershell.exe', args, {
      cwd,
      env: { ...process.env, CLAUDE_CODE_HEADLESS: '1' },
      windowsHide: true,
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let finalResult = null;
    let finalSessionId = null;
    let streamedText = '';       // accumulates assistant partials for final output
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { proc.kill(); } catch {}
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      if (useStreaming) {
        // Parse newline-delimited JSON events.
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const evt = JSON.parse(line);
            if (evt.type === 'system') {
              if (evt.session_id) finalSessionId = evt.session_id;
              // Only forward the initial session-init event; filter out the
              // internal hook_started / hook_response chatter.
              if (evt.subtype === 'init') {
                onProgress({
                  type: 'system',
                  sessionId: evt.session_id,
                  model: evt.model,
                  cwd: evt.cwd,
                  tools: evt.tools,
                  subtype: evt.subtype,
                });
              }
            } else if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
              for (const c of evt.message.content) {
                if (c.type === 'text' && c.text) {
                  streamedText += c.text;
                  onProgress({ type: 'text', content: c.text });
                } else if (c.type === 'tool_use') {
                  onProgress({
                    type: 'tool_use',
                    id: c.id,
                    name: c.name,
                    input: c.input,
                    content: c.name, // back-compat
                  });
                } else if (c.type === 'thinking' && c.thinking) {
                  onProgress({ type: 'thinking', content: c.thinking });
                }
              }
            } else if (evt.type === 'user' && evt.message && Array.isArray(evt.message.content)) {
              // Tool results come back wrapped as a "user" turn.
              for (const c of evt.message.content) {
                if (c.type === 'tool_result') {
                  const raw = typeof c.content === 'string'
                    ? c.content
                    : (Array.isArray(c.content) ? c.content.map(p => p.text || '').join('') : '');
                  onProgress({
                    type: 'tool_result',
                    toolUseId: c.tool_use_id,
                    isError: !!c.is_error,
                    content: raw,
                  });
                }
              }
            } else if (evt.type === 'result') {
              finalResult = evt;
              if (evt.session_id) finalSessionId = evt.session_id;
            }
          } catch {} // ignore malformed lines
        }
      }
    });
    proc.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });

    proc.on('close', (code) => {
      clearTimeout(timer);
      try { fs.unlinkSync(promptFile); } catch {}
      const durationMs = Date.now() - startTime;
      let output;
      if (useStreaming) {
        output = streamedText.trim() || (finalResult && finalResult.result) || stderrBuf.trim() || '[no output]';
        if (finalResult && finalResult.is_error) output = `⚠️ ${output}`;
      } else if (useSession) {
        // non-stream JSON mode
        const raw = stdoutBuf.trim() || stderrBuf.trim() || '[no output]';
        output = raw;
        if (raw.startsWith('{')) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed.session_id) finalSessionId = parsed.session_id;
            output = parsed.result || parsed.error || raw;
            if (parsed.is_error) output = `⚠️ ${output}`;
          } catch {}
        }
      } else {
        output = (stdoutBuf || stderrBuf || '[no output]').trim();
      }
      if (useSession && finalSessionId) saveSessionId(chatId, finalSessionId);
      const success = code === 0 && !killed;
      if (killed) console.error(`[executor] Claude Code timed out after ${Math.round(durationMs/1000)}s`);
      else if (!success) console.error(`[executor] Claude Code exit ${code}`);

      logApiCall({
        model: 'claude-code-cli',
        inputTokens: Math.ceil(truncatedPrompt.length / 4),
        outputTokens: Math.ceil(output.length / 4),
        source,
        prompt: truncatedPrompt.slice(0, 100),
        trigger: taskId || 'claude-code-executor',
      });
      logEntry({
        platform: 'claude-code-executor',
        type: 'build',
        summary: `Claude Code ${success ? 'completed' : 'failed'}: ${truncatedPrompt.slice(0, 80)}`,
        details: `Duration: ${Math.round(durationMs / 1000)}s | Output: ${output.slice(0, 300)}`,
        project: 'OpenClaw',
      });
      resolve({ output, success, durationMs, sessionId: finalSessionId });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      try { fs.unlinkSync(promptFile); } catch {}
      const durationMs = Date.now() - startTime;
      resolve({ output: `⚠️ Could not start Claude Code: ${err.message}`, success: false, durationMs });
    });
  });
}

/**
 * Check if Claude Code CLI is available
 */
function isClaudeAvailable() {
  return !!claudeBin();
}

module.exports = { executeWithClaude, isClaudeAvailable, clearSession, getSessionId, getSessionStatus };
