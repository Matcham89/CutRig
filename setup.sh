#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

echo "=== CutRig Setup (macOS / Apple Silicon) ==="

# 1. Check Node 22+
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22+ not found. Installing via Homebrew..."
  brew install node
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "ERROR: CutRig requires Node.js 22+ (found $(node -v)). Upgrade with: brew upgrade node"
  exit 1
fi
echo "✓ Node: $(node -v)"

# 2. Check FFmpeg / FFprobe
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  echo "FFmpeg not found. Installing via Homebrew..."
  brew install ffmpeg
fi
echo "✓ FFmpeg: $(ffmpeg -version | head -n 1)"

# 3. Setup local WhisperX venv (reuse existing ~/.cache/video-editor/whisperx-venv if present)
if [[ -n "${WHISPERX_PYTHON:-}" && -x "${WHISPERX_PYTHON}" ]]; then
  echo "✓ Using WHISPERX_PYTHON=${WHISPERX_PYTHON}"
elif [[ -x "$HOME/.cache/video-editor/whisperx-venv/bin/python" ]]; then
  echo "✓ Reusing existing WhisperX venv at ~/.cache/video-editor/whisperx-venv"
elif [[ -x "$SCRIPT_DIR/.venv/bin/python" ]]; then
  echo "✓ Using existing local .venv"
else
  PY_BIN="$(command -v python3.11 || command -v python3 || true)"
  if [[ -z "$PY_BIN" ]]; then
    echo "Python 3.11 not found. Installing via Homebrew..."
    brew install python@3.11
    PY_BIN="$(brew --prefix python@3.11)/bin/python3.11"
  fi
  echo "Creating local WhisperX virtual environment at $SCRIPT_DIR/.venv ..."
  "$PY_BIN" -m venv "$SCRIPT_DIR/.venv"
  "$SCRIPT_DIR/.venv/bin/pip" install --upgrade pip
  if [[ -f "$SCRIPT_DIR/requirements.txt" ]]; then
    "$SCRIPT_DIR/.venv/bin/pip" install -r "$SCRIPT_DIR/requirements.txt"
  else
    "$SCRIPT_DIR/.venv/bin/pip" install whisperx
  fi
  echo "✓ WhisperX installed in $SCRIPT_DIR/.venv"
fi

# 4. Detect installed headless AI CLIs (optional)
echo ""
echo "Detected optional CLIs (for ✨ AI Director & ⚡ Colab GPU bursts):"
for cli in agy claude codex opencode colab; do
  if command -v "$cli" >/dev/null 2>&1 || [[ -x "$HOME/.local/bin/$cli" ]]; then
    echo "  ✓ $cli"
  else
    echo "  · $cli (not installed — optional)"
  fi
done

chmod +x "$SCRIPT_DIR/Launch CutRig.command" "$SCRIPT_DIR/server.mjs" "$SCRIPT_DIR/transcribe.py" "$SCRIPT_DIR/exporter.py"

echo ""
echo "=== Setup complete! ==="
echo "Start CutRig:"
echo "  node server.mjs"
echo "Or double-click: Launch CutRig.command"
echo "Then open: http://127.0.0.1:4173"
