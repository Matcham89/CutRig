/**
 * CutRig — Security, Path Boundary & Input Validation Helpers (Node 22, zero dependencies)
 */

import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export const ALLOWED_WHISPER_MODELS = new Set([
  'large-v3',
  'large-v3-turbo',
  'medium.en',
  'medium',
  'small.en',
  'small',
  'base.en',
  'base',
  'tiny.en',
  'tiny',
]);

export const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
export const ALLOWED_OVERLAY_EXTS = new Set([
  '.mp4', '.mov', '.m4v', '.webm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);

const MUTABLE_PROJECT_FIELDS = new Set([
  'name',
  'rawWords',
  'cues',
  'speechRanges',
  'timelineSegments',
  'overlays',
  'zoomBeats',
  'style',
  'cutConfig',
  'aiDirector',
  'postCopy',
]);

function resolveRealOrNearestExisting(rawPath) {
  const lexical = path.resolve(String(rawPath));
  const suffix = [];
  let cur = lexical;
  while (true) {
    try {
      if (fs.existsSync(cur)) {
        const realBase = fs.realpathSync(cur);
        return suffix.length ? path.join(realBase, ...suffix.reverse()) : realBase;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return suffix.length ? path.join(cur, ...suffix.reverse()) : cur;
    }
    suffix.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Returns true strictly when targetPath resolves inside rootDir (or equals rootDir),
 * dereferencing symlinks on any existing path component (preventing e.g. `/Volumes/Macintosh HD -> /`).
 * Rejects sibling-prefix tricks like `/exports-other` when rootDir is `/exports`.
 */
export function isPathInside(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const resolvedRoot = resolveRealOrNearestExisting(rootDir);
  const resolvedTarget = resolveRealOrNearestExisting(targetPath);
  if (!resolvedRoot || !resolvedTarget) return false;
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function safeDecodeUriComponent(raw) {
  try {
    return decodeURIComponent(String(raw ?? ''));
  } catch {
    return null;
  }
}

export function validateProjectId(rawId) {
  const decoded = safeDecodeUriComponent(rawId);
  if (!decoded || !/^[a-zA-Z0-9_-]{1,80}$/.test(decoded)) {
    throw new HttpError(400, 'Invalid project ID');
  }
  return decoded;
}

export function validateWhisperModel(rawModel) {
  const model = String(rawModel || 'large-v3').trim();
  if (!ALLOWED_WHISPER_MODELS.has(model)) {
    throw new HttpError(400, `Unsupported Whisper model: ${model}`);
  }
  return model;
}

export function isSafeHttpUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return true;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isAllowedLocalHost(hostHeader, port) {
  if (!hostHeader) return true;
  const h = String(hostHeader).trim().toLowerCase();
  return (
    h === `127.0.0.1:${port}` ||
    h === `localhost:${port}` ||
    h === `[::1]:${port}` ||
    h === '127.0.0.1' ||
    h === 'localhost'
  );
}

/**
 * Rejects cross-site browser requests (CSRF / DNS rebinding) while allowing
 * same-origin browser requests and non-browser local tools (curl, scripts).
 */
export function isAllowedLocalOrigin(originHeader, secFetchSite, port) {
  const sfs = String(secFetchSite || '').trim().toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
    return false;
  }
  if (!originHeader) return true;
  try {
    const u = new URL(String(originHeader));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
    if (!allowedHosts.has(u.hostname.toLowerCase())) return false;
    const effectivePort = u.port || (u.protocol === 'https:' ? '443' : '80');
    return String(effectivePort) === String(port);
  } catch {
    return false;
  }
}

export function sanitizeProjectPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new HttpError(400, 'Invalid project update payload');
  }
  const clean = {};
  for (const [k, v] of Object.entries(patch)) {
    if (MUTABLE_PROJECT_FIELDS.has(k)) {
      clean[k] = v;
    }
  }
  if (clean.cutConfig && typeof clean.cutConfig === 'object') {
    // Strip arbitrary filesystem lutPath writes from browser payloads unless empty
    const lut = String(clean.cutConfig.lutPath || '').trim();
    if (lut && !/\.(cube|3dl)$/i.test(lut)) {
      clean.cutConfig = { ...clean.cutConfig, lutPath: '' };
    }
  }
  return clean;
}
