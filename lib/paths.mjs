/**
 * CutRig — Configurable Storage Paths, Mount Roots & CLI Binary Discovery
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const STUDIO_ROOT = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(STUDIO_ROOT, 'public');
export const PATHS_CONFIG_FILE = path.join(STUDIO_ROOT, '.studio-paths.json');
export const GEMINI_KEY_FILE = path.join(STUDIO_ROOT, '.gemini-key');
export const POSTIZ_CONFIG_FILE = path.join(STUDIO_ROOT, '.postiz-config.json');

export const TRANSCRIBE_SCRIPT = path.join(STUDIO_ROOT, 'transcribe.py');
export const EXPORTER_SCRIPT = path.join(STUDIO_ROOT, 'exporter.py');
export const COLAB_WHISPERX_SCRIPT = path.join(STUDIO_ROOT, 'workers', 'colab', 'whisperx_gpu.py');

export function defaultVolumesRoot() {
  if (process.platform === 'darwin') return '/Volumes';
  const user = os.userInfo().username;
  for (const candidate of [`/run/media/${user}`, `/media/${user}`, '/media', '/mnt']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '/Volumes';
}

export function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

export function loadSavedPathsConfig() {
  try {
    if (fs.existsSync(PATHS_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(PATHS_CONFIG_FILE, 'utf8')) || {};
    }
  } catch {
    // ignore corrupt config
  }
  return {};
}

function buildPathsFromConfig(saved = {}) {
  const dataDir = expandHome(process.env.CUTRIG_DATA_DIR || process.env.SHORTCAP_DATA_DIR || saved.dataDir) || STUDIO_ROOT;
  return {
    dataDir,
    inboxDir: expandHome(process.env.CUTRIG_INBOX_DIR || process.env.SHORTCAP_INBOX_DIR || saved.inboxDir) || path.join(dataDir, 'inbox'),
    overlaysDir: expandHome(process.env.CUTRIG_OVERLAYS_DIR || process.env.SHORTCAP_OVERLAYS_DIR || saved.overlaysDir) || path.join(dataDir, 'overlays'),
    projectsDir: expandHome(process.env.CUTRIG_PROJECTS_DIR || process.env.SHORTCAP_PROJECTS_DIR || saved.projectsDir) || path.join(dataDir, 'projects'),
    exportsDir: expandHome(process.env.CUTRIG_EXPORTS_DIR || process.env.SHORTCAP_EXPORTS_DIR || saved.exportsDir) || path.join(dataDir, 'exports'),
    thumbsDir: path.join(dataDir, '.thumbs'),
    volumesDir: expandHome(process.env.CUTRIG_VOLUMES_DIR || process.env.SHORTCAP_VOLUMES_DIR || saved.volumesDir) || defaultVolumesRoot(),
    skillsDir: expandHome(process.env.CUTRIG_SKILLS_DIR || process.env.SHORTCAP_SKILLS_DIR || saved.skillsDir) || path.join(STUDIO_ROOT, 'skills'),
  };
}

function ensureWritableDirs(paths) {
  for (const dir of [paths.inboxDir, paths.overlaysDir, paths.projectsDir, paths.exportsDir, paths.thumbsDir]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
  }
}

export function validateStudioPathsConfig(candidateSaved = {}) {
  const candidate = buildPathsFromConfig(candidateSaved);
  ensureWritableDirs(candidate);
  return candidate;
}

export function resolveStudioPaths() {
  const saved = loadSavedPathsConfig();
  const candidate = buildPathsFromConfig(saved);
  try {
    ensureWritableDirs(candidate);
    return candidate;
  } catch (err) {
    console.warn(`[CutRig Paths] Saved path unavailable (${err.message}); falling back to workspace defaults.`);
    const fallback = buildPathsFromConfig({});
    ensureWritableDirs(fallback);
    return fallback;
  }
}

let currentPaths = resolveStudioPaths();

export function getStudioPaths() {
  return currentPaths;
}

export function refreshStudioPaths() {
  currentPaths = resolveStudioPaths();
  return currentPaths;
}

export function resolveWhisperxPython() {
  const candidates = [
    process.env.WHISPERX_PYTHON,
    path.join(STUDIO_ROOT, '.venv', 'bin', 'python'),
    path.join(os.homedir(), '.cache/video-editor/whisperx-venv/bin/python'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'python3';
}

export function findCliBin(name) {
  const candidates = [
    path.join(os.homedir(), '.local/bin', name),
    path.join('/opt/homebrew/bin', name),
    path.join('/usr/local/bin', name),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}
