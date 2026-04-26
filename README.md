# Pavilion

> A self-hosted web UI for Claude Code. Voice. Vision. Cost meter. Terminal. Web tools. Sub-5-minute install.

If you have **Claude Code** installed and a terminal that can run `node`, you have everything you need.

---

## What you get

- **Real chat interface** that talks to your local `claude` CLI (your Max plan, your sessions)
- **🎙 Voice input** — push-to-talk in any browser; long-press for hands-free with hotword
- **📷 Drag-drop screenshots and images** — Claude actually sees the pixels (native vision)
- **💎 Live cost meter** — reads Claude Code's session logs, shows $/turn and monthly projection
- **⌨ Persistent terminal drawer** — real shell with history (Ctrl+\` to toggle)
- **🌐 Web search + fetch** slash commands — `/search ...`, `/web <url>`, `/research ...` (Playwright-backed)
- **🔍 Shadow critic** — every reply auto-graded by a local LLM (if Ollama installed)
- **▲▼ Outcome tracking** — thumbs voting → win-rate per skill displayed in header
- **Markdown + syntax-highlighted** streaming output
- **Mobile-friendly** — works in mobile Chrome/Safari over Tailscale or your LAN

All on `http://127.0.0.1:18789`. Your data stays on your machine.

---

## Install (~3 minutes)

If you have Claude Code installed already, just **drop this folder in front of Claude** and say:

```
Read CLAUDE.md and install this for me.
```

Claude will run the prereq checks, install dependencies, generate your auth secret, and start the server. Done.

If you'd rather do it manually:

```bash
cd pavilion
npm install
node setup.js          # generates config.json with random auth secret
node server.js         # starts the server
# → open the URL it prints
```

---

## Requirements

- **Node.js 18+**
- **Claude Code CLI** logged in (`npm install -g @anthropic-ai/claude-code`, then `claude` once to authenticate)
- **Windows 10/11** for the terminal drawer + the optional screen-recording features. Mac/Linux: chat works, terminal might need tweaks.
- **Ollama** (optional) — needed for the shadow critic. Install from https://ollama.com, then `ollama pull qwen2.5:7b-instruct`.

---

## What it costs

**$0** beyond your existing Claude Code subscription. Pavilion is a UI — it doesn't make any external API calls itself. Everything routes through your local Claude Code binary which uses whatever plan you already pay for.

---

## Privacy

- Server binds to `127.0.0.1` by default — never the public network.
- Auth via random secret in `config.json` (generated on setup, gitignored).
- All data (chat sessions, uploads, voting log) lives in the local `data/` directory.
- The shadow critic, when enabled, runs entirely on your local Ollama. Nothing leaves your machine.
- No telemetry. No accounts. No upsell.

To wipe everything: `rm -rf data/ config.json` and re-run setup.

---

## What's not in v0.1 (opt-in features for later)

These exist in the author's full setup but aren't packaged here yet — too tied to specific environments. PRs welcome.

- Screen-RAG (continuous screenshot + OCR + searchable timeline)
- File-RAG (semantic search over your codebase via embeddings)
- Multi-agent debate panel (3 parallel personas)
- Computer Use mode (Claude drives a real Chromium via Playwright MCP)
- Telegram integration
- Lanes (per-project persistent sessions)

---

## License

MIT.

## Made by

[@yorkis](https://github.com/yorkis) — fork freely, share with friends, don't sell it commercially without saying hi.
