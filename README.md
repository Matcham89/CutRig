# CutRig

[![Latest Release](https://img.shields.io/github/v/release/Matcham89/CutRig?sort=semver)](https://github.com/Matcham89/CutRig/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-purple.svg)](LICENSE)
[![CI & Security](https://github.com/Matcham89/CutRig/actions/workflows/ci.yml/badge.svg)](https://github.com/Matcham89/CutRig/actions/workflows/ci.yml)
[![CodeQL SAST](https://github.com/Matcham89/CutRig/actions/workflows/codeql.yml/badge.svg)](https://github.com/Matcham89/CutRig/actions/workflows/codeql.yml)
[![macOS Release](https://github.com/Matcham89/CutRig/actions/workflows/release.yml/badge.svg)](https://github.com/Matcham89/CutRig/actions/workflows/release.yml)

A fast, **local-first, bring-your-own-AI video editing rig** for macOS / Apple Silicon — zero npm dependencies, zero cloud lock-in, native **4K / 3K / 1080p** FFmpeg VideoToolbox export, local **WhisperX** word-level captions, and a pluggable **headless AI CLI director** (`claude`, `codex`, `opencode`, `agy`, or any stdin CLI).

Built for fast **short-form** camera-to-post workflows today, with an extensible local architecture designed to grow into **long-form** editing as well.

Plug in a camera via **USB-C**, insert an **SD card**, or drag & drop a clip → edit cuts, hooks, punch-in zooms, B-roll overlays, and animated captions → export ready-to-post MP4 + `.srt` locally (with optional self-hosted **Postiz** publishing if you want it).

---

## Features

- **USB-C Camera & SD Card Auto-Import + Safe Eject:** Automatically scans mounted cameras and SD cards in `/Volumes` (`DCIM/`, Sony `PRIVATE/M4ROOT/CLIP/`, `MP_ROOT/`, or root MP4/MOV clips), imports non-destructively with live `%`/GB progress and duplicate-click protection, automatically remuxes Sony XAVC PCM audio to AAC (`-c:v copy`, lossless video) for instant browser playback, and safely ejects via `diskutil eject`.
- **Short-Form (`9:16`) & Long-Form (`16:9`) Ready:** Auto-matches widescreen `16:9` or vertical `9:16` preview on import with a 1-click aspect switcher and **`💬 Caption Overlay: ON / OFF`** toggle (works before and after import so long-form videos stay visually clean while audio still transcribes for AI Director & `.SRT`).
- **Local Word-Level Transcription + Optional Colab GPU Burst:** Runs local **WhisperX** (`large-v3` / `small.en` / `base.en`, CPU `int8`) + FFmpeg `-vn` silence detection by default — or flip the top-bar toggle to **⚡ Colab T4 / L4 GPU** (`faster-whisper` `large-v3-turbo`) to transcribe 10-minute 4K videos in ~65 seconds via [`google-colab-cli`](https://github.com/googlecolab/colab-cli). Extracts only a tiny 16 kHz mono MP3 locally and **always shuts the VM down automatically** in a `finally` block.
- **Bring Your Own Headless AI CLI:** Plug into the AI coding CLI subscription you already use (or a local model via `ollama`), guided by plain-English Markdown skills in [`skills/`](skills/):
  - **Antigravity CLI** (`agy --print`)
  - **Claude Code CLI** (`claude -p`)
  - **Codex CLI** (`codex exec -`)
  - **OpenCode CLI** (`opencode run`)
  - **Custom Headless CLI** (any command reading a prompt from `stdin`, e.g. `ollama run qwen3`, `llm`)
  - Optional **Gemini API Key** fallback
- **One-Click Editorial Actions (`✓ Applied` + `↩ Undo`):**
  - **3 Opening Hook variants** with live negative-space placement presets, X/Y sliders, size, and duration (`1.2s–6.0s`).
  - **Multi-cut timeline** with draggable amber selection bracket, lossless coalesced cut undo, and 50-step `Cmd+Z` / `Cmd+Shift+Z` history.
  - **Timed Punch-In & Smooth Push-In Zoom Beats** rendered live at 60fps and baked into export.
  - **Photo & Video B-Roll Overlays** (strictly muted B-roll so main voice audio stays clean), draggable on preview and timeline.
  - **Log / D-Log M & Vivid** camera color modes + 9:16 mobile safe-zone guides.
- **Native Resolution & Bitrate Preservation:** 1080p exports at 1080p, 3K exports at 3K, 4K exports at 4K (`2160×3840` / `3840×2160`) with pixel-identical browser Canvas 2D caption plates + Apple Silicon `h264_videotoolbox` encoding.
- **Optional Postiz Integration:** Leave unticked to export locally only, or connect a self-hosted/cloud [Postiz](https://github.com/gitroomhq/postiz-app) server for optional opt-in publishing with per-platform copy tabs and automatic 4K → 1080p Instagram compliance transcoding.

---

## Quick Install (macOS / Apple Silicon)

### Prerequisites
- macOS (Apple Silicon recommended for VideoToolbox hardware encoding)
- [Homebrew](https://brew.sh) (used by `setup.sh` if `node`, `ffmpeg`, or `python3.11` aren't installed yet)
- Optional: any headless AI CLI (`claude`, `codex`, `opencode`, `agy`, `ollama`, etc.)

### 1. Clone & Run Setup
```bash
git clone https://github.com/Matcham89/CutRig.git
cd CutRig
chmod +x setup.sh
./setup.sh
```

`setup.sh` verifies Node.js + FFmpeg, creates a local Python `.venv` with `whisperx` (or reuses an existing venv via `WHISPERX_PYTHON`), and detects which headless AI CLIs are installed.

### 2. Launch
```bash
node server.mjs
```
*(Or double-click `Launch CutRig.command`.)*

Open **`http://127.0.0.1:4173`**.

---

## Customizing Your Editing Style (`skills/`)

CutRig loads Markdown skill files from [`skills/`](skills/) directly into the AI Director prompt on every run:
- [`skills/short-form-hook-director/SKILL.md`](skills/short-form-hook-director/SKILL.md) — 1.5s scroll-stop hook rules, 3-variant structure, anti-clickbait guardrails, safe-zone placement.
- [`skills/short-form-content-editor/SKILL.md`](skills/short-form-content-editor/SKILL.md) — A-cut tightening, retention pacing, punch-in/push-in zoom beats, highlight word rules, and per-platform copy.
- [`skills/short-form-cta-strategist/SKILL.md`](skills/short-form-cta-strategist/SKILL.md) — Pre-scoped starter template for adding call-to-action rules.

Edit either active `SKILL.md` file in plain English to match your own tone, brand colors, or editing preferences — the next **✨ AI Director** run picks up your changes automatically.

---

## Optional: Google Colab GPU Worker (`colab` CLI)

CutRig runs 100% locally on Mac CPU by default. If you have a Google Colab subscription and want instant NVIDIA GPU bursts (huge speedup on long-form transcription and future VFX/upscaling workers):

1. Install the official Colab CLI once:
   ```bash
   uv tool install google-colab-cli
   ```
2. Sign in once in your terminal:
   ```bash
   colab sessions
   ```
3. In CutRig's **Captions** tab, switch the engine from **`Local CPU (Default)`** to **`⚡ Colab T4 GPU`** (or **`L4`**) and click **Test Colab** to verify sign-in (allocates no VM).

**How it stays fast & cheap (Golden Rule):**
- CutRig never uploads raw 4K video when a GPU task doesn't need it — for WhisperX it extracts a tiny 16 kHz mono MP3 (~0.5 MB/min) locally with FFmpeg first.
- Every job runs in an isolated `--config` temp session via [`workers/colab-worker.mjs`](workers/colab-worker.mjs) and **guarantees `colab stop` in a `finally` block** so no GPU VM is ever left running.
- Modular GPU worker scripts live in [`workers/colab/`](workers/colab/) (currently `whisperx_gpu.py`; designed to plug in SAM 2 / MatAnyone text-behind-speaker mattes, Demucs audio cleanup, Real-ESRGAN 4K upscaling, and Flux/LTX B-roll generation).

---

## Optional: Self-Hosted Postiz Publishing

CutRig works 100% locally without Postiz. If you run [Postiz](https://github.com/gitroomhq/postiz-app), you can optionally connect it:

1. Click **`🚀 Postiz (Optional)`** in the top bar.
2. Enter your Postiz Server URL (e.g. `https://your-postiz-server.example.com`) and your **Postiz Public API Key** (*Postiz → Settings → Public API*).
3. Optionally add a **Fast LAN Upload URL** (e.g. `http://192.168.1.50:4007`) — CutRig automatically uses it on your local network for multi-hundred-MB uploads and falls back to your public HTTPS URL away from home.
4. After exporting any clip, **`☐ Publish via Postiz?`** starts unticked. Tick it only when you want to send that clip (as **Publish Now**, **Schedule**, or **Draft**) with tailored per-platform titles, captions, and hashtags.

All local credentials are stored strictly in `.postiz-config.json` (`0600`, git-ignored).

---

## Storage, Drives & Configurable File Paths

Every folder is **explicitly configurable** — either from the **`⚙️ Paths`** button in the top bar (saved locally in git-ignored `.studio-paths.json`, takes effect immediately with no restart) or via environment variables (useful for putting projects/exports on an external SSD):

| Setting / Env Var | Default | What Goes Here |
|---|---|---|
| `CUTRIG_VOLUMES_DIR` | `/Volumes` *(macOS)* / `/run/media/$USER` *(Linux)* | Mount root scanned for USB-C cameras & SD cards (and `⏏ Eject`) |
| `CUTRIG_DATA_DIR` | `./` *(repo folder)* | Base directory for all user data folders below |
| `CUTRIG_INBOX_DIR` | `<DATA_DIR>/inbox` | Non-destructive local copies of imported camera / SD / dropped videos |
| `CUTRIG_PROJECTS_DIR` | `<DATA_DIR>/projects` | Per-clip `project.json` (transcripts, cuts, zooms, overlays, style) |
| `CUTRIG_EXPORTS_DIR` | `<DATA_DIR>/exports` | Rendered final MP4 videos and companion `.srt` subtitle files |
| `CUTRIG_OVERLAYS_DIR` | `<DATA_DIR>/overlays` | Uploaded photo and video B-roll overlays |
| `CUTRIG_SKILLS_DIR` | `./skills` | Editable Markdown skills loaded into the AI Director prompt |
| `CUTRIG_PORT` | `4173` | Local web server port |
| `WHISPERX_PYTHON` | `./.venv/bin/python` | Custom Python binary with `whisperx` installed |
| `CUTRIG_COLAB_BIN` | auto-detected `colab` | Optional custom path to `google-colab-cli` binary |
| `CUTRIG_COLAB_AUTH` | `oauth2` | Optional Colab CLI auth mode (`oauth2` or `adc`) |
| `POSTIZ_URL` | *(empty)* | Optional Postiz server URL |
| `POSTIZ_LAN_URL` | *(empty)* | Optional fast local LAN Postiz URL |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Default model if using the optional Gemini API fallback |

Example running with all data & exports stored on an external SSD:
```bash
CUTRIG_DATA_DIR="/Volumes/MySSD/CutRigData" node server.mjs
```

---

## Architecture

- **`server.mjs`** — Zero-dependency Node 22 HTTP router, project/job orchestrator & `createAppServer()` factory.
- **`lib/`** — Modular server core: `paths.mjs` (configurable storage & CLI discovery), `security.mjs` (Host/Origin CSRF guards, path boundaries, payload validation), `media.mjs` (FFprobe, HTTP 206 streaming, camera/SD scan & Sony AAC remux), `ai-director.mjs` (Markdown skills + headless CLIs + Gemini API), and `postiz.mjs` (optional publishing client).
- **`workers/colab-worker.mjs` & `workers/colab/`** — Optional reusable Google Colab GPU worker (isolated session state, guaranteed VM teardown, `whisperx_gpu.py`).
- **`transcribe.py`** — Local WhisperX word alignment + FFmpeg `silencedetect`.
- **`exporter.py`** — Source-matched FFmpeg filter graph (coalesced cuts, timed punch-in/push-in zooms, muted rounded photo/video overlays, `ffconcat` PNG caption plates, VideoToolbox / `libx264` encoding).
- **`public/`** — Zero-build native browser ES modules: `timeline.js` (timeline & resolution math), `caption-renderer.js` (Canvas 2D preview & export plates), `ui-utils.js`, `postiz-ui.js`, and `app.js` / `index.html` / `styles.css`.
- **`tests/cutrig.test.mjs`** — Zero-dependency Node + Python parity, security, AI parser, Postiz settings, and HTTP integration tests (`npm test`).

## Releases, CI & Security

- **CI & Vulnerability Checks (`.github/workflows/ci.yml`):** Runs syntax checks, ShellCheck, Node/Python parity tests (`npm test`) on `ubuntu-latest`, plus **Trivy** vulnerability, secret, and misconfiguration scanning on every push & PR.
- **Static Analysis (`.github/workflows/codeql.yml`):** Weekly + per-PR GitHub **CodeQL** SAST across JavaScript and Python.
- **macOS Apple Silicon Releases (`.github/workflows/release.yml`):** Pushing a version tag (`git tag v0.1.0 && git push origin v0.1.0`) or running the workflow manually verifies tests, packages `CutRig-<tag>-macos-arm64.tar.gz` and `.zip`, generates `SHA256SUMS.txt`, signs GitHub build provenance attestations, and publishes a GitHub Release automatically.
- **Automated Version PRs (`renovate.json`):** Managed by **Renovate** (pins GitHub Action digests and opens weekly grouped PRs + immediate security vulnerability PRs).

## License

MIT — see [`LICENSE`](LICENSE).
