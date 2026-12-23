# Security Policy

## Threat Model & Local-First Trust Boundary

CutRig is designed as a **local-first desktop web application** bound strictly to `127.0.0.1` (loopback). It is **not** intended to be exposed directly to the public internet.

Built-in hardening includes:
- Strict `127.0.0.1` binding with `Host`, `Origin`, and `Sec-Fetch-Site` validation to prevent DNS rebinding and cross-site request forgery (CSRF).
- Strict `projectId` validation and canonical `path.relative` boundary checks (`lib/security.mjs`) preventing directory traversal.
- Array-argument subprocess invocation (`spawn`/`execFile`, no `shell: true`) and explicit allowlists for Whisper models and editable project fields.
- Local credentials (`.postiz-config.json`, `.gemini-key`) stored with `0600` permissions and excluded from Git.
- Automated **Trivy** vulnerability/secret/misconfig scanning and **CodeQL** SAST on every PR and push to `main`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for suspected security vulnerabilities.

Instead, report privately using **GitHub Security Advisories** ("Report a vulnerability" under the **Security** tab of `Matcham89/CutRig`). Include reproduction steps, affected file paths, and impact. We will acknowledge reports within 72 hours and ship a fix before public disclosure.
