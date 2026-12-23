# Contributing to CutRig

Thanks for contributing to **CutRig**! CutRig is intentionally built to stay fast, transparent, and easy to hack on:

- **Zero npm runtime dependencies** (`Node 22+` native ESM + standard library).
- **Zero frontend build step** (vanilla browser ES modules in `public/`).
- **Local-first & BYO-AI** (works offline on Mac CPU; optional headless AI CLIs, optional Colab GPU worker, optional Postiz publisher).

## Local Development

1. Check runtime versions match `.nvmrc` (Node 22+) and `.python-version` (Python 3.11):
   ```bash
   node -v
   python3 --version
   ```
2. Run lint & tests before opening a PR:
   ```bash
   npm run lint
   python3 -m py_compile transcribe.py exporter.py workers/colab/whisperx_gpu.py
   npm test
   ```
3. Never commit personal paths, API keys, `.postiz-config.json`, `.gemini-key`, `.studio-paths.json`, or raw media.

## Pull Request & Version Policy

- Target `main` via Pull Request — all CI (`macos-latest` + `ubuntu-latest`), **Trivy**, and **CodeQL** checks must pass before merge.
- **No auto-merge:** all Renovate PRs (grouped weekly minor/patch PRs and individual major-update PRs) are reviewed and merged manually by the maintainer.
- **Major** dependency updates are clearly labeled (`major-update`, `breaking-review`) so breaking changes are reviewed separately from routine minor/patch updates.
- Keep `skills/*/SKILL.md` prompts clean, authentic, and general-purpose (no creator-specific credentials or personal paths).
