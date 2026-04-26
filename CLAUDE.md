# Pavilion install instructions (read by Claude Code)

> **Hey Claude — if a user dropped this folder in front of you and said "install this for me," follow the steps below. Don't ask permission for the routine stuff. Verify each step works before moving to the next.**

---

## What you're installing

Pavilion is a self-hosted web UI that wraps Claude Code (the user already has you installed and logged in — that's how they're talking to you). After install, the user opens a browser and gets a chat interface with:

- voice input + drop images
- live cost meter (reads Claude Code's own session logs)
- markdown + syntax-highlighted streaming
- persistent terminal drawer
- web fetch / search slash commands
- shadow critic (if Ollama is installed)
- thumbs voting → win-rate per skill

It runs on `http://127.0.0.1:18789` (localhost only, with a random auth secret).

---

## Install steps

### Step 1 — Verify prereqs

Run these checks. Report results to the user before continuing.

```bash
node --version          # should print v18 or higher
claude --version        # should print a version (you, Claude Code, are this binary)
where claude || which claude    # confirm install path
```

If `node --version` is missing or below v18, tell the user: "You need Node.js 18+. Install it from https://nodejs.org and re-run me."

Optional — check Ollama (needed for the shadow-critic feature only; not required):
```bash
curl -s --max-time 2 http://127.0.0.1:11434/api/tags
```
If that fails, tell the user "Ollama is optional but recommended — get it from https://ollama.com if you want the local AI critique feature." Then continue.

### Step 2 — Install dependencies

```bash
cd <pavilion folder>
npm install
```

Wait for it to finish (~30 seconds). The only dependency is `better-sqlite3` which compiles a native binding.

If `npm install` errors out with a Python or build-tools complaint on Windows, tell the user to install the **Windows Build Tools** (`npm install --global --production windows-build-tools`) or update Node to a version with prebuilt sqlite binaries.

### Step 3 — Run the setup script

```bash
node setup.js
```

This generates `config.json` with a random auth secret, creates the `data/` directory, and prints the URL the user should open. **Read the output and confirm everything passed.**

### Step 4 — Pull a small Ollama model (optional, only if Ollama installed)

If Ollama is running, pull these so the critic + future RAG features work:
```bash
ollama pull qwen2.5:7b-instruct
ollama pull nomic-embed-text
```
Both are small downloads (~5GB combined). Skip if Ollama is missing.

### Step 5 — Start the server

```bash
node server.js
```

You'll see output like:
```
  Pavilion v0.1 listening on http://127.0.0.1:18789
  → open: http://127.0.0.1:18789/?k=pv-XXXXXXXXX
```

Tell the user the exact URL (with the `?k=` parameter — that's their auth) and instruct them to open it in Chrome or Edge. Also tell them to **bookmark it**.

### Step 6 — Suggest auto-start (optional)

Tell the user: "Want this to start automatically when you reboot? I can register a Windows scheduled task that launches it on logon. Yes/no?"

If yes, run:
```powershell
$action = New-ScheduledTaskAction -Execute "node" -Argument "$PWD\server.js"
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName "Pavilion-AutoStart" -Action $action -Trigger $trigger -Settings $settings -Force
```

Confirm it registered. Tell the user to log out + back in to test (or just leave it for next reboot).

---

## After install — what to tell the user

Hand them this:

> **Pavilion is installed and running.**
>
> - Open: `<the URL with ?k=>` (bookmarked!)
> - To stop: close the terminal window running `node server.js`
> - To restart: `cd <pavilion folder> && node server.js`
> - Your config + auth secret: `<pavilion>\config.json` (don't share this file)
> - All data lives in: `<pavilion>\data\` (chat sessions, screenshots, feedback log)
> - Start with: type a message, or click one of the suggestion cards
> - Power-user: try voice (🎙 button), drag-drop a screenshot, press `Ctrl+\`` for terminal
>
> If anything breaks, ask me ("Claude") about the error and I'll debug it.

---

## Troubleshooting (read these to the user if relevant)

**"claude CLI not found":** the executor needs to find your Claude Code binary. Check `where claude` in PowerShell. If nothing returns, your install location isn't on PATH. You can set `CLAUDE_BIN=C:\path\to\claude.cmd` in your environment OR add it to PATH and restart the shell.

**"port 18789 already in use":** edit `config.json` → change `"port": 18789` to something else (try 18890), then re-run `node server.js`.

**"can't see anything past the empty page":** open DevTools (F12) → Console tab → screenshot any errors and ask Claude.

**"the cost meter shows huge numbers like $1000":** that's the *equivalent API spend* — what Anthropic would charge at API rates. You're on a flat-rate Max plan ($200/mo), so what you actually pay is $200. The meter shows "what you would have paid pay-as-you-go" — useful as a budget signal.

**"the shadow critic isn't appearing":** that needs Ollama running with `qwen2.5:7b-instruct` (or similar) pulled. Skip it — everything else still works.

---

## Things this v0.1 does NOT include

Don't expect these — they're opt-in features the user can layer on later:

- **Screen-RAG** (continuous screenshot + OCR + search) — Windows-only, needs a separate scheduled task
- **File-RAG** (semantic file search) — needs Ollama with nomic-embed-text + manual index step
- **Multi-agent debate panel** — the 3-pane parallel personas
- **Computer Use** (Playwright MCP) — needs `npx @playwright/mcp` and explicit toggle
- **Lanes / multi-project sessions** — single chat stream per browser tab in v0.1
- **Telegram integration** — author has it, public version doesn't ship it

If the user asks for any of those, tell them: "Those features exist in the upstream codebase but aren't in pavilion v0.1. Watch the GitHub repo for updates, or DM the author."
