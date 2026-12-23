#!/usr/bin/env node
/**
 * CutRig — Local-First Video Editor (Node 22, zero npm dependencies)
 *
 * Features:
 * - Auto-detects cameras via USB-C and SD cards in /Volumes (DJI, Sony, GoPro, Insta360, etc.) + safe eject
 * - Non-destructive local import & HTTP 206 byte-range video streaming for smooth 4K scrubbing
 * - Local WhisperX word-level captions + FFmpeg silence detection
 * - Pluggable headless AI CLI director (Antigravity, Claude Code, Codex, OpenCode, or any stdin CLI) + editable Markdown skills
 * - Source-matched 4K/3K/1080p Apple Silicon VideoToolbox FFmpeg export (cuts, zooms, overlays, Canvas captions)
 * - Optional self-hosted Postiz publishing bridge (per-platform copy, Instagram auto-compliance transcode)
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getColabInfo, checkColabAuth, runColabJob, ALLOWED_COLAB_GPUS } from './workers/colab-worker.mjs';
import { groupWordsIntoCues, formatSrt } from './public/timeline.js';
import {
  HttpError,
  isPathInside,
  validateProjectId,
  safeDecodeUriComponent,
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  isSafeHttpUrl,
  sanitizeProjectPatch,
  validateWhisperModel,
} from './lib/security.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.CUTRIG_PORT || process.env.SHORTCAP_PORT || 4173);
const HOST = '127.0.0.1';

const STUDIO_ROOT = __dirname;
const PUBLIC_DIR = path.join(STUDIO_ROOT, 'public');
const PATHS_CONFIG_FILE = path.join(STUDIO_ROOT, '.studio-paths.json');
const GEMINI_KEY_FILE = path.join(STUDIO_ROOT, '.gemini-key');
const POSTIZ_CONFIG_FILE = path.join(STUDIO_ROOT, '.postiz-config.json');
const DEFAULT_POSTIZ_URL = (process.env.POSTIZ_URL || '').trim().replace(/\/+$/, '');
const DEFAULT_POSTIZ_LAN_URL = (process.env.POSTIZ_LAN_URL || '').trim().replace(/\/+$/, '');

function defaultVolumesRoot() {
  if (process.platform === 'darwin') return '/Volumes';
  const user = os.userInfo().username;
  for (const candidate of [`/run/media/${user}`, `/media/${user}`, '/media', '/mnt']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '/Volumes';
}

function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

function loadSavedPathsConfig() {
  try {
    if (fs.existsSync(PATHS_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(PATHS_CONFIG_FILE, 'utf8')) || {};
    }
  } catch {
    // ignore corrupt config
  }
  return {};
}

function resolveStudioPaths() {
  const saved = loadSavedPathsConfig();
  const dataDir = expandHome(process.env.CUTRIG_DATA_DIR || process.env.SHORTCAP_DATA_DIR || saved.dataDir) || STUDIO_ROOT;
  const paths = {
    dataDir,
    inboxDir: expandHome(process.env.CUTRIG_INBOX_DIR || process.env.SHORTCAP_INBOX_DIR || saved.inboxDir) || path.join(dataDir, 'inbox'),
    overlaysDir: expandHome(process.env.CUTRIG_OVERLAYS_DIR || process.env.SHORTCAP_OVERLAYS_DIR || saved.overlaysDir) || path.join(dataDir, 'overlays'),
    projectsDir: expandHome(process.env.CUTRIG_PROJECTS_DIR || process.env.SHORTCAP_PROJECTS_DIR || saved.projectsDir) || path.join(dataDir, 'projects'),
    exportsDir: expandHome(process.env.CUTRIG_EXPORTS_DIR || process.env.SHORTCAP_EXPORTS_DIR || saved.exportsDir) || path.join(dataDir, 'exports'),
    thumbsDir: path.join(dataDir, '.thumbs'),
    volumesDir: expandHome(process.env.CUTRIG_VOLUMES_DIR || process.env.SHORTCAP_VOLUMES_DIR || saved.volumesDir) || defaultVolumesRoot(),
    skillsDir: expandHome(process.env.CUTRIG_SKILLS_DIR || process.env.SHORTCAP_SKILLS_DIR || saved.skillsDir) || path.join(STUDIO_ROOT, 'skills'),
  };
  for (const dir of [paths.inboxDir, paths.overlaysDir, paths.projectsDir, paths.exportsDir, paths.thumbsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}

let STUDIO_PATHS = resolveStudioPaths();
let INBOX_DIR = STUDIO_PATHS.inboxDir;
let OVERLAYS_DIR = STUDIO_PATHS.overlaysDir;
let PROJECTS_DIR = STUDIO_PATHS.projectsDir;
let EXPORTS_DIR = STUDIO_PATHS.exportsDir;
let THUMBS_DIR = STUDIO_PATHS.thumbsDir;

function refreshStudioPaths() {
  STUDIO_PATHS = resolveStudioPaths();
  INBOX_DIR = STUDIO_PATHS.inboxDir;
  OVERLAYS_DIR = STUDIO_PATHS.overlaysDir;
  PROJECTS_DIR = STUDIO_PATHS.projectsDir;
  EXPORTS_DIR = STUDIO_PATHS.exportsDir;
  THUMBS_DIR = STUDIO_PATHS.thumbsDir;
  return STUDIO_PATHS;
}

function resolveWhisperxPython() {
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

function findCliBin(name) {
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

const WHISPERX_PYTHON = resolveWhisperxPython();
const AGY_BIN = findCliBin('agy');
const CLAUDE_BIN = findCliBin('claude');
const CODEX_BIN = findCliBin('codex');
const OPENCODE_BIN = findCliBin('opencode');
const TRANSCRIBE_SCRIPT = path.join(STUDIO_ROOT, 'transcribe.py');
const EXPORTER_SCRIPT = path.join(STUDIO_ROOT, 'exporter.py');
const COLAB_WHISPERX_SCRIPT = path.join(STUDIO_ROOT, 'workers', 'colab', 'whisperx_gpu.py');

// Active async jobs (transcription / export / camera import)
const jobs = new Map();

function pruneStaleJobs() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, j] of jobs.entries()) {
    if (j.status !== 'running' && (j.finishedAt || 0) > 0 && j.finishedAt < cutoff) {
      jobs.delete(id);
    }
  }
}

function makeId(prefix = 'id') {
  pruneStaleJobs();
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'Request payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
}

async function readRawBodyToFile(req, destPath, maxBytes = 4 * 1024 * 1024 * 1024) {
  let total = 0;
  const ws = fs.createWriteStream(destPath);
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) {
        throw new Error('Uploaded file exceeds 4 GB limit');
      }
      if (!ws.write(chunk)) {
        await new Promise((resolve) => ws.once('drain', resolve));
      }
    }
    await new Promise((resolve, reject) => {
      ws.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    ws.destroy();
    await fsp.unlink(destPath).catch(() => {});
    throw err;
  }
  return total;
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.m4v': 'video/x-m4v',
    '.webm': 'video/webm',
    '.srt': 'text/plain; charset=utf-8',
  };
  return map[ext] || 'application/octet-stream';
}

async function streamFileWithRange(req, res, filePath) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const total = stat.size;
  const contentType = getMimeType(filePath);
  const range = req.headers.range;

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    const start = match && match[1] ? parseInt(match[1], 10) : 0;
    const end = match && match[2] ? Math.min(parseInt(match[2], 10), total - 1) : Math.min(start + 4 * 1024 * 1024 - 1, total - 1);
    if (start >= total || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

async function probeMedia(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name,pix_fmt,color_transfer,color_primaries,r_frame_rate:stream_tags=rotate:format=duration,size',
    '-show_entries', 'stream_side_data=rotation',
    '-of', 'json',
    filePath,
  ]);
  const parsed = JSON.parse(stdout || '{}');
  const stream = (parsed.streams && parsed.streams[0]) || {};
  const fmt = parsed.format || {};
  let width = Number(stream.width || 1080);
  let height = Number(stream.height || 1920);
  let rot = 0;
  if (stream.tags && stream.tags.rotate) rot = Math.round(Number(stream.tags.rotate));
  for (const sd of stream.side_data_list || []) {
    if (sd.rotation !== undefined) rot = Math.round(Number(sd.rotation));
  }
  if (Math.abs(rot) === 90 || Math.abs(rot) === 270) {
    [width, height] = [height, width];
  }
  const durationMs = Math.max(0, Math.round(Number(fmt.duration || 0) * 1000));
  const sizeBytes = Number(fmt.size || 0);
  const pixFmt = String(stream.pix_fmt || '');
  const is10Bit = pixFmt.includes('10');
  return {
    width,
    height,
    durationMs,
    sizeBytes,
    codec: String(stream.codec_name || ''),
    pixFmt,
    is10Bit,
    likelyDLogM: is10Bit && String(stream.color_transfer || '') === '',
  };
}

async function probeAudioCodec(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name',
      '-of', 'default=nw=1:nk=1',
      filePath,
    ], { timeout: 15000 });
    return String(stdout || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function streamCopyWithProgress(srcPath, destPath, totalBytes, onProgress) {
  return new Promise((resolve, reject) => {
    const rs = fs.createReadStream(srcPath, { highWaterMark: 4 * 1024 * 1024 });
    const ws = fs.createWriteStream(destPath);
    let copied = 0;
    let lastEmit = 0;
    rs.on('data', (chunk) => {
      copied += chunk.length;
      const now = Date.now();
      if (now - lastEmit >= 250 || copied >= totalBytes) {
        lastEmit = now;
        if (onProgress) onProgress(copied, totalBytes);
      }
    });
    rs.on('error', (err) => { ws.destroy(); reject(err); });
    ws.on('error', (err) => { rs.destroy(); reject(err); });
    ws.on('finish', () => resolve(copied));
    rs.pipe(ws);
  });
}

function remuxCameraClipWithProgress(srcPath, destPath, durationMs, onProgress) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error', '-y',
      '-i', srcPath,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', '256k',
      '-movflags', '+faststart',
      '-progress', 'pipe:1',
      destPath,
    ];
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrBuf = '';
    child.stdout.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        const m = /^out_time_us=(\d+)/.exec(line.trim());
        if (m && durationMs > 0 && onProgress) {
          const pct = Math.min(0.98, Number(m[1]) / (durationMs * 1000));
          onProgress(pct);
        }
      }
    });
    child.stderr.on('data', (c) => { stderrBuf += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(stderrBuf.trim().slice(-400) || `ffmpeg remux exited ${code}`));
      resolve();
    });
  });
}

function startCameraImportJob(srcPath, options = {}) {
  // Deduplicate concurrent imports of the exact same camera/SD file
  for (const existing of jobs.values()) {
    if (existing.type === 'import' && existing.srcPath === srcPath && existing.status === 'running') {
      return existing;
    }
  }
  const origName = path.basename(srcPath);
  const ext = path.extname(origName) || '.mp4';
  const stem = path.basename(origName, ext).replace(/[^a-zA-Z0-9_-]+/g, '_');
  const destName = `${stem}_${Date.now().toString(36)}.mp4`;
  const destPath = path.join(INBOX_DIR, destName);
  const st = fs.statSync(srcPath);
  const jobId = makeId('imp');
  const job = {
    id: jobId,
    type: 'import',
    srcPath,
    name: origName,
    status: 'running',
    stage: 'copying',
    progress: 0.01,
    copiedBytes: 0,
    totalBytes: st.size || 0,
    project: null,
    error: null,
  };
  jobs.set(jobId, job);

  (async () => {
    try {
      const [audioCodec, meta] = await Promise.all([
        probeAudioCodec(srcPath),
        probeMedia(srcPath).catch(() => ({ durationMs: 0 })),
      ]);
      // Sony XAVC & pro cameras store PCM audio in MP4 which browsers play silently;
      // lossless-video remux (-c:v copy -c:a aac) writes to SSD once and makes browser playback work!
      if (audioCodec.startsWith('pcm_')) {
        job.stage = 'importing_remux_aac';
        await remuxCameraClipWithProgress(srcPath, destPath, meta.durationMs || 0, (pct) => {
          job.progress = Math.max(0.02, Math.min(0.92, pct * 0.92));
          job.copiedBytes = Math.round(job.totalBytes * pct);
        });
      } else {
        job.stage = 'copying';
        await streamCopyWithProgress(srcPath, destPath, job.totalBytes, (copied, total) => {
          job.copiedBytes = copied;
          if (total > 0) job.progress = Math.max(0.02, Math.min(0.92, (copied / total) * 0.92));
        });
      }
      job.stage = 'creating_project';
      job.progress = 0.95;
      const project = await createProjectFromVideoFile(destPath, origName, 'camera_sd', options);
      job.project = project;
      job.progress = 1.0;
      job.stage = 'done';
      job.status = 'done';
    } catch (err) {
      await fsp.rm(destPath, { force: true }).catch(() => {});
      job.status = 'error';
      job.error = err.message || 'Camera/SD import failed';
    }
  })();

  return job;
}

async function ensureThumbnail(videoPath) {
  const hash = crypto.createHash('sha1').update(`${videoPath}`).digest('hex').slice(0, 14);
  const thumbPath = path.join(THUMBS_DIR, `${hash}.jpg`);
  if (fs.existsSync(thumbPath)) return `/thumbs/${hash}.jpg`;
  try {
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y',
      '-ss', '0.4',
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', 'scale=320:-2',
      '-q:v', '5',
      thumbPath,
    ]);
    return `/thumbs/${hash}.jpg`;
  } catch {
    return null;
  }
}

async function scanDjiVolumes() {
  const volumesDir = STUDIO_PATHS.volumesDir;
  const result = { connected: false, volumesDir, volumes: [], clips: [], permissionWarning: null };
  let entries = [];
  try {
    entries = await fsp.readdir(volumesDir, { withFileTypes: true });
  } catch (err) {
    result.permissionWarning = `Could not read ${volumesDir} (${err.code || err.message}). Check path in ⚙️ Paths or grant Removable Volumes access.`;
    return result;
  }

  const skipNames = new Set(['Macintosh HD', 'Macintosh HD - Data', 'Preboot', 'Recovery', 'VM', 'Update']);
  for (const entry of entries) {
    if (skipNames.has(entry.name) || entry.name.startsWith('.') || entry.name.startsWith('Time Machine')) continue;
    const volPath = path.join(volumesDir, entry.name);
    const dcimPath = path.join(volPath, 'DCIM');
    const sonyClipPath = path.join(volPath, 'PRIVATE', 'M4ROOT', 'CLIP');
    const mpRootPath = path.join(volPath, 'MP_ROOT');

    // Support USB-C cameras & SD cards: DCIM/* (DJI/GoPro/Canon/Insta360), Sony M4ROOT/CLIP, MP_ROOT, or root MP4/MOV
    const candidateDirs = [];
    const hasCameraDir = fs.existsSync(dcimPath) || fs.existsSync(sonyClipPath) || fs.existsSync(mpRootPath);
    if (fs.existsSync(dcimPath)) {
      candidateDirs.push(dcimPath);
      try {
        for (const sd of await fsp.readdir(dcimPath, { withFileTypes: true })) {
          if (sd.isDirectory() && !sd.name.startsWith('.')) candidateDirs.push(path.join(dcimPath, sd.name));
        }
      } catch {}
    }
    if (fs.existsSync(sonyClipPath)) candidateDirs.push(sonyClipPath);
    if (fs.existsSync(mpRootPath)) {
      candidateDirs.push(mpRootPath);
      try {
        for (const sd of await fsp.readdir(mpRootPath, { withFileTypes: true })) {
          if (sd.isDirectory() && !sd.name.startsWith('.')) candidateDirs.push(path.join(mpRootPath, sd.name));
        }
      } catch {}
    }
    // Also check top-level folder of removable SD cards for loose MP4/MOV clips
    candidateDirs.push(volPath);

    const foundClips = [];
    const seenPaths = new Set();
    for (const dir of candidateDirs) {
      let files = [];
      try {
        files = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || f.name.startsWith('._') || f.name.startsWith('.')) continue;
        const ext = path.extname(f.name).toLowerCase();
        if (ext !== '.mp4' && ext !== '.mov' && ext !== '.m4v') continue;
        const fullPath = path.join(dir, f.name);
        if (seenPaths.has(fullPath)) continue;
        seenPaths.add(fullPath);
        try {
          const st = await fsp.stat(fullPath);
          foundClips.push({
            volume: entry.name,
            name: f.name,
            fullPath,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            isDjiNamed: f.name.toUpperCase().startsWith('DJI_'),
          });
        } catch {
          // ignore unreadable file
        }
      }
    }

    if (foundClips.length > 0 || hasCameraDir) {
      result.connected = true;
      result.volumes.push({ name: entry.name, path: volPath, clipCount: foundClips.length });
      result.clips.push(...foundClips);
    }
  }

  // Sort newest first & cap thumbnail probing to top 16 clips for snappy response
  result.clips.sort((a, b) => b.mtimeMs - a.mtimeMs);
  result.clips = result.clips.slice(0, 16);

  for (const clip of result.clips) {
    try {
      const meta = await probeMedia(clip.fullPath);
      clip.durationMs = meta.durationMs;
      clip.width = meta.width;
      clip.height = meta.height;
      clip.is10Bit = meta.is10Bit;
      clip.thumbUrl = await ensureThumbnail(clip.fullPath);
    } catch {
      clip.durationMs = 0;
    }
  }

  return result;
}

async function getGeminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  if (process.env.GOOGLE_API_KEY) return process.env.GOOGLE_API_KEY.trim();
  try {
    const key = (await fsp.readFile(GEMINI_KEY_FILE, 'utf8')).trim();
    return key || null;
  } catch {
    return null;
  }
}

async function saveGeminiApiKey(key) {
  const cleaned = String(key || '').trim();
  if (!cleaned) {
    await fsp.unlink(GEMINI_KEY_FILE).catch(() => {});
    return;
  }
  await fsp.writeFile(GEMINI_KEY_FILE, cleaned + '\n', { mode: 0o600 });
}

function projectJsonPath(projectId) {
  const safeId = validateProjectId(projectId);
  return path.join(PROJECTS_DIR, safeId, 'project.json');
}

async function loadProject(projectId) {
  const p = projectJsonPath(projectId);
  const raw = await fsp.readFile(p, 'utf8');
  const proj = JSON.parse(raw);
  // Relocate videoPath/overlay paths seamlessly if the data folder was moved or renamed
  if (proj.videoPath && !fs.existsSync(proj.videoPath)) {
    const candidate = path.join(INBOX_DIR, proj.videoFile || path.basename(proj.videoPath));
    if (fs.existsSync(candidate)) proj.videoPath = candidate;
  }
  if (Array.isArray(proj.overlays)) {
    for (const ov of proj.overlays) {
      if (ov.filePath && !fs.existsSync(ov.filePath)) {
        const candidate = path.join(OVERLAYS_DIR, path.basename(ov.filePath));
        if (fs.existsSync(candidate)) ov.filePath = candidate;
      }
    }
  }
  return proj;
}

async function saveProject(project) {
  const dir = path.join(PROJECTS_DIR, project.id);
  await fsp.mkdir(dir, { recursive: true });
  project.updatedAt = Date.now();
  await fsp.writeFile(projectJsonPath(project.id), JSON.stringify(project, null, 2), 'utf8');
  return project;
}

async function listProjects() {
  let dirs = [];
  try {
    dirs = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const items = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    try {
      const proj = await loadProject(d.name);
      items.push({
        id: proj.id,
        name: proj.name,
        createdAt: proj.createdAt,
        updatedAt: proj.updatedAt,
        durationMs: proj.metadata?.durationMs || 0,
        width: proj.metadata?.width || 0,
        height: proj.metadata?.height || 0,
        thumbUrl: proj.thumbUrl || null,
        wordCount: (proj.rawWords || []).length,
        sourceType: proj.sourceType || 'local',
      });
    } catch {
      // skip corrupt project folder
    }
  }
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return items;
}

async function createProjectFromVideoFile(videoPath, originalName, sourceType = 'local', options = {}) {
  const meta = await probeMedia(videoPath);
  const thumbUrl = await ensureThumbnail(videoPath);
  const id = makeId('proj');
  const baseName = path.basename(originalName, path.extname(originalName));
  const isAlreadyVertical = meta.height >= meta.width;

  const project = {
    id,
    name: baseName,
    sourceType,
    videoPath,
    videoUrl: `/media/inbox/${encodeURIComponent(path.basename(videoPath))}`,
    thumbUrl,
    metadata: meta,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    rawWords: [],
    cues: [],
    speechRanges: [],
    timelineSegments: [{ id: 'seg_0', startMs: 0, endMs: meta.durationMs, isDeleted: false }],
    overlays: [],
    style: {
      showCaptions: typeof options.showCaptions === 'boolean' ? options.showCaptions : isAlreadyVertical,
      preset: 'active_purple',
      fontSizeScale: 1.0,
      verticalPosition: 0.74,
      maxWordsPerCue: 4,
      uppercase: false,
      showSafeZones: false,
      openingHookText: '',
      showOpeningHook: false,
    },
    cutConfig: {
      trimStartMs: 0,
      trimEndMs: meta.durationMs,
      aspectPreset: isAlreadyVertical ? '9:16' : '16:9',
      videoZoom: 1.0,
      videoPanX: 0.0,
      videoPanY: 0.0,
      autoCutSilences: false,
      colorMode: meta.likelyDLogM ? 'dlogm' : 'normal',
      lutPath: '',
      isAlreadyVertical,
    },
    aiDirector: null,
  };
  await saveProject(project);
  return project;
}

function groupWordsServer(words, maxWordsPerCue = 4) {
  return groupWordsIntoCues(words, maxWordsPerCue);
}

async function detectSilencesLocal(videoPath, durationMs) {
  try {
    const { stderr } = await execFileAsync('ffmpeg', [
      '-hide_banner', '-nostats',
      '-i', videoPath,
      '-vn',
      '-af', 'silencedetect=noise=-34dB:d=0.45',
      '-f', 'null', '-',
    ], { maxBuffer: 10 * 1024 * 1024, timeout: 120000 });
    const silences = [];
    let curStart = null;
    for (const line of String(stderr || '').split('\n')) {
      const mStart = /silence_start:\s*([0-9.]+)/.exec(line);
      if (mStart) {
        curStart = Math.round(parseFloat(mStart[1]) * 1000);
        continue;
      }
      const mEnd = /silence_end:\s*([0-9.]+)/.exec(line);
      if (mEnd && curStart !== null) {
        silences.push([curStart, Math.round(parseFloat(mEnd[1]) * 1000)]);
        curStart = null;
      }
    }
    if (curStart !== null && durationMs > curStart) {
      silences.push([curStart, durationMs]);
    }
    const speech = [];
    let cursor = 0;
    for (const [sStart, sEnd] of silences) {
      if (sStart > cursor) speech.push({ startMs: cursor, endMs: sStart });
      cursor = Math.max(cursor, sEnd);
    }
    if (durationMs > cursor) speech.push({ startMs: cursor, endMs: durationMs });
    return speech.length ? speech : [{ startMs: 0, endMs: durationMs }];
  } catch {
    return [{ startMs: 0, endMs: durationMs }];
  }
}

async function extractAudioMp3Local(videoPath, outMp3) {
  await execFileAsync('ffmpeg', [
    '-v', 'error', '-y',
    '-i', videoPath,
    '-vn', '-ac', '1', '-ar', '16000',
    '-c:a', 'libmp3lame', '-b:a', '64k',
    outMp3,
  ], { timeout: 180000 });
}

function startTranscriptionJob(project, modelName = 'large-v3', options = {}) {
  const engine = options.engine === 'colab' ? 'colab' : 'local';
  const gpu = ALLOWED_COLAB_GPUS.has(String(options.gpu || 'T4').toUpperCase())
    ? String(options.gpu || 'T4').toUpperCase()
    : 'T4';
  const jobId = makeId('tx');
  const outPath = path.join(PROJECTS_DIR, project.id, 'transcript.json');
  const job = {
    id: jobId,
    type: 'transcribe',
    engine,
    gpu: engine === 'colab' ? gpu : null,
    projectId: project.id,
    status: 'running',
    stage: 'starting',
    progress: 0.02,
    error: null,
  };
  jobs.set(jobId, job);

  if (engine === 'colab') {
    (async () => {
      const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cutrig_colab_tx_'));
      try {
        job.stage = 'extracting_audio_local';
        job.progress = 0.06;
        const meta = await probeMedia(project.videoPath);
        const durationMs = meta.durationMs || project.durationMs || 0;
        const speechRanges = await detectSilencesLocal(project.videoPath, durationMs);

        const mp3Path = path.join(workDir, 'audio16k.mp3');
        const wordsJsonPath = path.join(workDir, 'words.json');
        await extractAudioMp3Local(project.videoPath, mp3Path);

        await runColabJob({
          gpu,
          scriptPath: COLAB_WHISPERX_SCRIPT,
          uploads: [[mp3Path, '/content/audio.mp3']],
          downloads: [['/content/words.json', wordsJsonPath]],
          env: {
            WHISPER_MODEL: modelName,
            INPUT_AUDIO: '/content/audio.mp3',
            OUTPUT_JSON: '/content/words.json',
          },
          timeoutSec: 600,
          onProgress: ({ stage, progress }) => {
            if (stage) job.stage = stage;
            if (typeof progress === 'number') job.progress = progress;
          },
        });

        const remoteData = JSON.parse(await fsp.readFile(wordsJsonPath, 'utf8'));
        const payload = {
          durationMs,
          model: modelName,
          engine: 'colab',
          gpu: remoteData.gpuName || gpu,
          words: remoteData.words || [],
          speechRanges,
        };
        await fsp.mkdir(path.dirname(outPath), { recursive: true });
        await fsp.writeFile(outPath, JSON.stringify(payload, null, 2), 'utf8');

        const freshProj = await loadProject(project.id);
        freshProj.rawWords = payload.words;
        freshProj.speechRanges = speechRanges;
        freshProj.cues = groupWordsServer(freshProj.rawWords, freshProj.style?.maxWordsPerCue || 4);
        await saveProject(freshProj);

        job.status = 'done';
        job.stage = 'done';
        job.progress = 1.0;
        job.wordCount = freshProj.rawWords.length;
        job.gpuName = payload.gpu;
      } catch (err) {
        job.status = 'error';
        job.error = err.message || 'Colab WhisperX job failed';
      } finally {
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    })();
    return job;
  }

  const pythonBin = fs.existsSync(WHISPERX_PYTHON) ? WHISPERX_PYTHON : 'python3';
  const safeModel = validateWhisperModel(modelName);
  const child = spawn(pythonBin, [
    TRANSCRIBE_SCRIPT,
    '--input', project.videoPath,
    '--output', outPath,
    '--model', safeModel,
  ], {
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
  });

  child.on('error', (err) => {
    job.status = 'error';
    job.finishedAt = Date.now();
    job.error = `Failed to launch WhisperX (${pythonBin}): ${err.message}`;
  });

  let stderrBuf = '';
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const evt = JSON.parse(trimmed);
        if (evt.stage) job.stage = evt.stage;
        if (typeof evt.progress === 'number') job.progress = evt.progress;
      } catch {
        // ignore non-json stdout
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  child.on('close', async (code) => {
    if (code !== 0) {
      job.status = 'error';
      job.error = stderrBuf.trim().slice(-600) || `WhisperX exited with code ${code}`;
      return;
    }
    try {
      const data = JSON.parse(await fsp.readFile(outPath, 'utf8'));
      const freshProj = await loadProject(project.id);
      freshProj.rawWords = data.words || [];
      freshProj.speechRanges = data.speechRanges || [];
      freshProj.cues = groupWordsServer(freshProj.rawWords, freshProj.style?.maxWordsPerCue || 4);
      await saveProject(freshProj);
      job.status = 'done';
      job.progress = 1.0;
      job.wordCount = freshProj.rawWords.length;
    } catch (err) {
      job.status = 'error';
      job.error = err.message;
    }
  });

  return job;
}

async function listLiveGeminiModels() {
  const apiKey = await getGeminiApiKey();
  const fallback = {
    source: 'default',
    recommended: 'gemini-3.8-flash',
    models: [
      { id: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash (Recommended GA)', description: 'Fast, cost-effective workhorse' },
      { id: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview', description: 'Preview Flash tier' },
      { id: 'gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview', description: 'Higher reasoning tier' },
    ],
  };
  if (!apiKey) return fallback;

  const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
  if (!resp.ok) {
    return { ...fallback, warning: `Could not list live models (${resp.status}); using validated defaults.` };
  }
  const data = await resp.json();
  const live = (data.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => ({
      id: String(m.name || '').replace(/^models\//, ''),
      displayName: m.displayName || String(m.name || '').replace(/^models\//, ''),
      description: m.description || '',
    }))
    .filter((m) => /^gemini-/i.test(m.id) && !/embedding|imagen|veo|tts|audio|live/i.test(m.id));

  if (!live.length) return fallback;

  // Prefer newest GA Flash model (e.g. gemini-3.8-flash) -> any non-lite flash -> first available
  const pickRecommended = () => {
    const exact = live.find((m) => m.id === 'gemini-3.8-flash');
    if (exact) return exact.id;
    const gaFlash = live.find((m) => /gemini-3\.\d+-flash$/i.test(m.id)) ||
      live.find((m) => /flash/i.test(m.id) && !/lite|1\.5|2\.0|2\.5/i.test(m.id)) ||
      live.find((m) => /flash/i.test(m.id));
    return (gaFlash || live[0]).id;
  };

  return {
    source: 'live_api',
    recommended: pickRecommended(),
    models: live.slice(0, 20),
  };
}

function getSkillSearchDirs() {
  return [...new Set([
    STUDIO_PATHS.skillsDir,
    path.join(STUDIO_ROOT, 'skills'),
    path.resolve(STUDIO_ROOT, '..', '.agents', 'skills'),
  ].filter(Boolean))];
}
const ACTIVE_SKILL_NAMES = ['short-form-hook-director', 'short-form-content-editor'];

function stripFrontmatter(md) {
  return String(md || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
}

function loadActiveEditorialSkills() {
  const loaded = [];
  const searchDirs = getSkillSearchDirs();
  for (const name of ACTIVE_SKILL_NAMES) {
    for (const dir of searchDirs) {
      const skillPath = path.join(dir, name, 'SKILL.md');
      try {
        if (fs.existsSync(skillPath)) {
          const body = stripFrontmatter(fs.readFileSync(skillPath, 'utf8'));
          if (body) {
            loaded.push({ name, body });
            break;
          }
        }
      } catch {
        // ignore missing/unreadable skill
      }
    }
  }
  return loaded;
}

function normalizeDirectorResult(parsed, meta) {
  const rawHooks = Array.isArray(parsed.openingHooks) ? parsed.openingHooks : [];
  const openingHooks = rawHooks
    .map((h) => ({
      text: String(h?.text || '').trim(),
      angle: String(h?.angle || 'Hook').trim(),
      recommendedPlacement: ['top_center', 'upper_left', 'center', 'above_captions'].includes(h?.recommendedPlacement)
        ? h.recommendedPlacement
        : 'top_center',
    }))
    .filter((h) => h.text);

  const primaryHook = String(parsed.openingHook || openingHooks[0]?.text || '').trim();
  if (primaryHook && !openingHooks.length) {
    openingHooks.push({ text: primaryHook, angle: 'Primary', recommendedPlacement: 'top_center' });
  }

  const brollSuggestions = (Array.isArray(parsed.brollSuggestions) ? parsed.brollSuggestions : [])
    .map((b) => {
      const timeMs = Math.max(0, Math.round(Number(b?.timeMs ?? 0)));
      const visualIdea = String(b?.visualIdea || '').trim();
      const rawType = String(b?.actionType || '').toLowerCase().trim();
      let actionType = ['punch_in', 'push_in', 'overlay'].includes(rawType) ? rawType : '';
      if (!actionType) {
        if (/\b(push[\s-]?in|slow[\s-]?zoom|gradual[\s-]?zoom)\b/i.test(visualIdea)) actionType = 'push_in';
        else if (/\b(punch[\s-]?in|zoom|crop[\s-]?in|close[\s-]?up)\b/i.test(visualIdea)) actionType = 'punch_in';
        else actionType = 'overlay';
      }
      const rawEnd = Number(b?.endMs ?? 0);
      const endMs = rawEnd > timeMs + 300 ? Math.round(rawEnd) : timeMs + 3000;
      const rawScale = Number(b?.zoomScale ?? 1.12);
      const zoomScale = Math.max(1.05, Math.min(1.25, Number.isFinite(rawScale) ? rawScale : 1.12));
      return { timeMs, endMs, actionType, zoomScale, visualIdea };
    })
    .filter((b) => b.visualIdea);

  return {
    generatedAt: Date.now(),
    ...meta,
    suggestedCuts: Array.isArray(parsed.suggestedCuts) ? parsed.suggestedCuts : [],
    wordFixes: Array.isArray(parsed.wordFixes) ? parsed.wordFixes : [],
    emphasisWordIds: Array.isArray(parsed.emphasisWordIds) ? parsed.emphasisWordIds : [],
    openingHook: primaryHook,
    openingHooks,
    hookCritique: String(parsed.hookCritique || '').trim(),
    brollSuggestions,
    postCopy: parsed.postCopy || { title: '', description: '', hashtags: [] },
  };
}

function buildEditorialPrompt(project) {
  const words = project.rawWords || [];
  const compactTranscript = words
    .map((w) => `[${w.id} ${(w.startMs / 1000).toFixed(2)}s-${(w.endMs / 1000).toFixed(2)}s] ${w.text}`)
    .join(' ');
  const activeSkills = loadActiveEditorialSkills();
  const skillsSection = activeSkills.length
    ? `\nApply these creator-approved editorial skills strictly:\n\n${activeSkills.map((s) => `=== SKILL: ${s.name} ===\n${s.body}`).join('\n\n')}\n`
    : '';

  return {
    activeSkillNames: activeSkills.map((s) => s.name),
    prompt: `You are a sharp, authentic late-2026 short-form video editor assisting a talking-head creator filming on a DJI Osmo Pocket 3.
Analyze this word-level timed transcript (total duration ${(project.metadata.durationMs / 1000).toFixed(2)}s) and return strictly valid JSON matching the schema below. Do not use any tools or read any files; everything you need is in the skills and transcript below.
${skillsSection}
Return ONLY a JSON object with this exact shape (no markdown fences, no commentary):
{
  "suggestedCuts": [
    { "startMs": 0, "endMs": 2400, "label": "False start", "reason": "Brief 1-sentence reason" }
  ],
  "wordFixes": [
    { "wordId": "w_4", "fixedText": "Osmo" }
  ],
  "emphasisWordIds": ["w_8", "w_19"],
  "openingHook": "Top recommended 3-6 word hook headline",
  "openingHooks": [
    { "text": "3-6 word curiosity gap hook", "angle": "Curiosity Gap", "recommendedPlacement": "top_center" },
    { "text": "3-6 word specific proof hook", "angle": "Direct Proof", "recommendedPlacement": "upper_left" },
    { "text": "3-6 word calm contrarian hook", "angle": "Contrarian", "recommendedPlacement": "top_center" }
  ],
  "hookCritique": "1 concise sentence on the first 2 seconds of delivery and ending loop potential",
  "brollSuggestions": [
    { "timeMs": 6200, "endMs": 9200, "actionType": "punch_in", "zoomScale": 1.12, "visualIdea": "Subtle 12% punch-in on the key takeaway" },
    { "timeMs": 14500, "endMs": 18000, "actionType": "overlay", "visualIdea": "Claim-specific visual or screenshot proving the exact spoken point" }
  ],
  "postCopy": {
    "title": "Punchy searchable Shorts title under 60 chars",
    "description": "First 125 chars act as a second hook; 2 short authentic lines max",
    "hashtags": ["#shorts", "#creator", "#devops"],
    "platforms": {
      "youtube": { "title": "Searchable Shorts title under 60 chars", "description": "2 short lines + value takeaway", "hashtags": ["#shorts", "#devops", "#tech"] },
      "instagram": { "caption": "Strong first-125-char hook above the fold + 1 short line", "hashtags": ["#reels", "#devops", "#creator", "#tech"] },
      "facebook": { "title": "Short clear Reel title", "caption": "Conversational 2-line caption for FB Reels", "hashtags": ["#reels", "#tech", "#devops"] },
      "tiktok": { "title": "Short punchy hook under 60 chars", "caption": "Short authentic conversational line", "hashtags": ["#tiktok", "#devops", "#tech"] }
    }
  }
}

Word-level transcript:
${compactTranscript}`,
  };
}

function extractJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  }
  return JSON.parse(cleaned || '{}');
}

function spawnWithStdin(bin, args, stdinText, timeoutMs = 150_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: STUDIO_ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Headless CLI (${bin}) timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Could not launch ${bin}: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(bin)} exited with code ${code}: ${(stderr || stdout).trim().slice(-320)}`));
    });
    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function splitCommandArgs(cmdStr) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (const ch of String(cmdStr || '').trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

async function runHeadlessCliDirector(project, provider, opts = {}) {
  const words = project.rawWords || [];
  if (!words.length) {
    throw new Error('Transcribe the video first so the AI Director has word-level timestamps to analyze.');
  }
  const { prompt, activeSkillNames } = buildEditorialPrompt(project);
  const startedAt = Date.now();
  let rawOutput = '';
  let modelLabel = provider;
  let durationSeconds = null;

  if (provider === 'antigravity') {
    const bin = findCliBin('agy') || AGY_BIN;
    if (!bin) throw new Error('Antigravity CLI (agy) not found on PATH. Choose another CLI (Claude, Codex, or Custom CLI).');
    const safeEffort = ['low', 'medium', 'high'].includes(String(opts.effort || 'low').toLowerCase())
      ? String(opts.effort || 'low').toLowerCase()
      : 'low';
    const { stdout } = await execFileAsync(
      bin,
      ['--output-format=json', '--disable-slash-commands', `--effort=${safeEffort}`, `--print=${prompt}`],
      { cwd: STUDIO_ROOT, maxBuffer: 16 * 1024 * 1024, timeout: 150_000 },
    );
    const outer = extractJsonObject(stdout);
    if (outer.status && outer.status !== 'SUCCESS') {
      throw new Error(`Antigravity CLI returned status ${outer.status}`);
    }
    rawOutput = outer.response || stdout;
    durationSeconds = outer.duration_seconds || ((Date.now() - startedAt) / 1000);
    modelLabel = `Antigravity CLI (${safeEffort})`;
  } else if (provider === 'claude') {
    const bin = findCliBin('claude') || CLAUDE_BIN;
    if (!bin) throw new Error('Claude Code CLI (claude) not found on PATH.');
    const { stdout } = await spawnWithStdin(bin, ['-p', '--output-format', 'json'], prompt);
    try {
      const outer = extractJsonObject(stdout);
      rawOutput = typeof outer.result === 'string' ? outer.result : stdout;
    } catch {
      rawOutput = stdout;
    }
    durationSeconds = (Date.now() - startedAt) / 1000;
    modelLabel = 'Claude Code CLI';
  } else if (provider === 'codex') {
    const bin = findCliBin('codex') || CODEX_BIN;
    if (!bin) throw new Error('Codex CLI (codex) not found on PATH.');
    const { stdout } = await spawnWithStdin(bin, ['exec', '-'], prompt);
    rawOutput = stdout;
    durationSeconds = (Date.now() - startedAt) / 1000;
    modelLabel = 'Codex CLI';
  } else if (provider === 'opencode') {
    const bin = findCliBin('opencode') || OPENCODE_BIN;
    if (!bin) throw new Error('OpenCode CLI (opencode) not found on PATH.');
    const args = ['run'];
    const ocModel = String(opts.opencodeModel || '').trim();
    if (ocModel) args.push('--model', ocModel);
    args.push(prompt);
    const { stdout } = await execFileAsync(bin, args, {
      cwd: STUDIO_ROOT,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 150_000,
    });
    rawOutput = stdout;
    durationSeconds = (Date.now() - startedAt) / 1000;
    modelLabel = ocModel ? `OpenCode (${ocModel})` : 'OpenCode CLI';
  } else if (provider === 'custom_cli') {
    const cmdStr = String(opts.customCliCmd || '').trim();
    if (!cmdStr) throw new Error('Enter a headless CLI command (for example: opencode run, claude -p, codex exec -, or ollama run qwen3).');
    const parts = splitCommandArgs(cmdStr);
    const bin = findCliBin(parts[0]) || parts[0];
    const args = parts.slice(1);
    const { stdout } = await spawnWithStdin(bin, args, prompt);
    rawOutput = stdout;
    durationSeconds = (Date.now() - startedAt) / 1000;
    modelLabel = `Custom CLI (${parts[0]})`;
  } else {
    throw new Error(`Unsupported CLI provider: ${provider}`);
  }

  const parsed = extractJsonObject(rawOutput);
  const directorResult = normalizeDirectorResult(parsed, {
    provider,
    model: modelLabel,
    durationSeconds,
    activeSkills: activeSkillNames,
  });

  project.aiDirector = directorResult;
  await saveProject(project);
  return directorResult;
}

async function runGeminiDirector(project, requestedModel = '') {
  const apiKey = await getGeminiApiKey();
  if (!apiKey) {
    throw new Error('No Gemini API key configured. Switch backend to "Antigravity Subscription" (free with your plan) or add a Gemini API key.');
  }
  const words = project.rawWords || [];
  if (!words.length) {
    throw new Error('Transcribe the video first so Gemini has word-level timestamps to analyze.');
  }

  const { prompt, activeSkillNames } = buildEditorialPrompt(project);
  const model = String(requestedModel || process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini API error (${resp.status}): ${errText.slice(0, 300)}`);
  }

  const data = await resp.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  const parsed = extractJsonObject(rawText);

  const directorResult = normalizeDirectorResult(parsed, {
    provider: 'gemini_api',
    model,
    activeSkills: activeSkillNames,
  });

  project.aiDirector = directorResult;
  await saveProject(project);
  return directorResult;
}

async function startExportJob(project, payload) {
  const jobId = makeId('exp');
  const job = {
    id: jobId,
    type: 'export',
    projectId: project.id,
    status: 'running',
    stage: 'preparing_captions',
    progress: 0.1,
    outputPath: null,
    outputUrl: null,
    srtPath: null,
    error: null,
  };
  jobs.set(jobId, job);

  (async () => {
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cutrig_exp_'));
    try {
      const safeName = project.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'short';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const outMp4 = path.join(EXPORTS_DIR, `${safeName}_${stamp}.mp4`);
      const outSrt = path.join(EXPORTS_DIR, `${safeName}_${stamp}.srt`);

      // Write pre-rendered pixel-identical transparent PNG caption plates from browser Canvas
      const captionFrames = [];
      const incomingFrames = Array.isArray(payload.captionFrames) ? payload.captionFrames : [];
      for (let i = 0; i < incomingFrames.length; i++) {
        const f = incomingFrames[i];
        const b64 = String(f.pngDataUrl || '').replace(/^data:image\/png;base64,/, '');
        if (!b64) continue;
        const pngPath = path.join(workDir, `cap_${String(i).padStart(4, '0')}.png`);
        await fsp.writeFile(pngPath, Buffer.from(b64, 'base64'));
        captionFrames.push({
          file: pngPath,
          startMs: f.startMs,
          endMs: f.endMs,
        });
      }

      // Resolve overlay file paths safely within OVERLAYS_DIR
      const remappedOverlays = (payload.remappedOverlays || []).map((ov) => {
        const candidate = ov.filePath
          ? path.resolve(String(ov.filePath))
          : path.join(OVERLAYS_DIR, path.basename(safeDecodeUriComponent(ov.url || '') || ''));
        return {
          ...ov,
          filePath: isPathInside(OVERLAYS_DIR, candidate) ? candidate : '',
        };
      });

      // Save .SRT alongside MP4
      if (Array.isArray(payload.remappedCues) && payload.remappedCues.length > 0) {
        await fsp.writeFile(outSrt, formatSrt(payload.remappedCues), 'utf8');
      }

      const specPath = path.join(workDir, 'export_spec.json');
      await fsp.writeFile(specPath, JSON.stringify({
        inputPath: project.videoPath,
        outputPath: outMp4,
        cutConfig: payload.cutConfig || project.cutConfig,
        keptRanges: payload.keptRanges || [],
        remappedZoomBeats: payload.remappedZoomBeats || [],
        remappedOverlays,
        captionFrames,
      }, null, 2));

      job.stage = 'rendering_videotoolbox';
      job.progress = 0.45;

      const child = spawn('python3', [EXPORTER_SCRIPT, '--spec', specPath], {
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      });

      let stderrBuf = '';
      child.stderr.on('data', (c) => { stderrBuf += c.toString('utf8'); });
      child.stdout.on('data', (c) => {
        for (const line of c.toString('utf8').split('\n')) {
          if (!line.trim().startsWith('{')) continue;
          try {
            const evt = JSON.parse(line.trim());
            if (evt.stage) job.stage = evt.stage;
          } catch {}
        }
      });

      await new Promise((resolve, reject) => {
        child.on('error', (err) => reject(new Error(`Failed to start FFmpeg exporter: ${err.message}`)));
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderrBuf.trim().slice(-500) || `FFmpeg exporter exited with code ${code}`));
        });
      });

      job.status = 'done';
      job.finishedAt = Date.now();
      job.progress = 1.0;
      job.outputPath = outMp4;
      job.outputUrl = `/media/exports/${encodeURIComponent(path.basename(outMp4))}`;
      job.srtPath = fs.existsSync(outSrt) ? outSrt : null;
    } catch (err) {
      job.status = 'error';
      job.finishedAt = Date.now();
      job.error = err.message;
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  })();

  return job;
}

// ---- Self-Hosted Postiz Integration (Optional Publish Pipeline) ----

async function getPostizConfig() {
  try {
    if (fs.existsSync(POSTIZ_CONFIG_FILE)) {
      const raw = JSON.parse(await fsp.readFile(POSTIZ_CONFIG_FILE, 'utf8'));
      const baseUrl = String(raw.baseUrl || DEFAULT_POSTIZ_URL).trim().replace(/\/+$/, '');
      const lanUrl = String(raw.lanUrl || DEFAULT_POSTIZ_LAN_URL).trim().replace(/\/+$/, '');
      const apiKey = String(raw.apiKey || '').trim();
      return { baseUrl, lanUrl, apiKey, configured: Boolean(baseUrl && apiKey) };
    }
  } catch {
    // ignore corrupt config
  }
  return { baseUrl: DEFAULT_POSTIZ_URL, lanUrl: DEFAULT_POSTIZ_LAN_URL, apiKey: '', configured: false };
}

async function savePostizConfig({ baseUrl, lanUrl, apiKey }) {
  const existing = await getPostizConfig();
  const cleanUrl = baseUrl === undefined ? existing.baseUrl : String(baseUrl || '').trim().replace(/\/+$/, '');
  const cleanLan = lanUrl === undefined ? existing.lanUrl : String(lanUrl || '').trim().replace(/\/+$/, '');
  if (!isSafeHttpUrl(cleanUrl) || !isSafeHttpUrl(cleanLan)) {
    throw new HttpError(400, 'Postiz URL must start with http:// or https://');
  }
  // Never forward an existing API key to a newly changed baseUrl (prevents SSRF key exfil)
  const urlChanged = baseUrl !== undefined && cleanUrl !== existing.baseUrl;
  const cleanKey = apiKey === undefined
    ? (urlChanged ? '' : existing.apiKey)
    : String(apiKey || '').trim();
  const next = { baseUrl: cleanUrl, lanUrl: cleanLan, apiKey: cleanKey };
  await fsp.writeFile(POSTIZ_CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return { ...next, configured: Boolean(cleanUrl && cleanKey) };
}

async function fetchPostizIntegrations(cfg) {
  if (!cfg?.apiKey || !cfg?.baseUrl) return [];
  const resp = await fetch(`${cfg.baseUrl}/api/public/v1/integrations`, {
    headers: { Authorization: cfg.apiKey },
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error(`Postiz returned ${resp.status}: ${txt.slice(0, 200) || resp.statusText}`);
  }
  const data = await resp.json();
  const list = Array.isArray(data) ? data : (data.integrations || []);
  return list
    .filter((ch) => !ch.disabled && !ch.deletedAt)
    .map((ch) => ({
      id: ch.id,
      name: ch.name || ch.profile || ch.identifier || 'Channel',
      provider: String(ch.identifier || ch.providerIdentifier || '').toLowerCase(),
      picture: ch.picture || null,
    }));
}

async function resolveFastPostizApiBase(cfg) {
  // Optional LAN URL fast-path for high-speed local uploads (Postiz still returns public upload URLs)
  if (cfg.lanUrl && cfg.lanUrl !== cfg.baseUrl) {
    try {
      const r = await fetch(`${cfg.lanUrl}/api/public/v1/is-connected`, {
        headers: { Authorization: cfg.apiKey },
        signal: AbortSignal.timeout(600),
      });
      if (r.ok) return cfg.lanUrl;
    } catch {
      // Away from home -> seamlessly use primary HTTPS URL
    }
  }
  return cfg.baseUrl;
}

async function uploadVideoToPostiz(cfg, filePath, filename, apiBase = null) {
  const targetBase = apiBase || cfg.baseUrl;
  const blob = await fs.openAsBlob(filePath, { type: 'video/mp4' });
  const form = new FormData();
  form.append('file', blob, filename || path.basename(filePath));
  const resp = await fetch(`${targetBase}/api/public/v1/upload`, {
    method: 'POST',
    headers: { Authorization: cfg.apiKey },
    body: form,
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error(`Postiz media upload failed (${resp.status}): ${txt.slice(0, 240)}`);
  }
  const uploaded = await resp.json();
  if (!uploaded?.id || !uploaded?.path) {
    throw new Error('Postiz upload succeeded but did not return media id/path.');
  }
  return { id: uploaded.id, path: uploaded.path };
}

async function transcodeForInstagram(srcPath, destPath) {
  // Instagram API limits: max width 1920px, max bitrate 25 Mbps, max 300 MB
  const common = [
    '-v', 'error', '-y',
    '-i', srcPath,
    '-vf', "scale='min(1080,iw)':-2:flags=lanczos,setsar=1",
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
  ];
  try {
    await execFileAsync('ffmpeg', [...common, '-c:v', 'h264_videotoolbox', '-b:v', '18M', '-maxrate', '22M', '-profile:v', 'high', destPath], { timeout: 180_000 });
  } catch {
    await execFileAsync('ffmpeg', [...common, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-maxrate', '22M', '-bufsize', '44M', destPath], { timeout: 240_000 });
  }
}

function clampText(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function fitYoutubeTags(rawTags) {
  // YouTube caps combined tag length at 500 chars (+2 per tag containing whitespace)
  const out = [];
  let total = 0;
  for (const raw of Array.isArray(rawTags) ? rawTags : []) {
    const label = String(raw || '').replace(/^#/, '').trim();
    if (!label) continue;
    const cost = label.length + (/\s/.test(label) ? 2 : 0);
    if (total + cost > 490) break;
    out.push({ value: label, label });
    total += cost;
  }
  return out;
}

function buildPostizSettings(provider, ch, opts) {
  const cleanTitle = clampText(ch.title || opts.fallbackTitle || 'New Short', 95) || 'New Short';

  if (provider === 'youtube') {
    return {
      __type: 'youtube',
      title: clampText(cleanTitle, 100),
      type: ['public', 'unlisted', 'private'].includes(opts.youtubePrivacy) ? opts.youtubePrivacy : 'public',
      selfDeclaredMadeForKids: 'no',
      made_with_ai: false,
      tags: fitYoutubeTags(ch.tags),
    };
  }
  if (provider === 'instagram' || provider === 'instagram-standalone') {
    return {
      __type: provider,
      post_type: 'post',
      is_trial_reel: false,
      made_with_ai: false,
      paid_partnership: false,
    };
  }
  if (provider === 'facebook') {
    return {
      __type: 'facebook',
      post_type: 'post',
      made_with_ai: false,
      ...(cleanTitle ? { title: clampText(cleanTitle, 255) } : {}),
    };
  }
  if (provider === 'tiktok' || provider === 'tiktok-business') {
    const method = opts.tiktokMethod === 'DIRECT_POST' ? 'DIRECT_POST' : 'UPLOAD';
    const privacy = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'].includes(opts.tiktokPrivacy)
      ? opts.tiktokPrivacy
      : 'PUBLIC_TO_EVERYONE';
    return {
      __type: provider,
      title: clampText(cleanTitle, 90),
      privacy_level: method === 'DIRECT_POST' ? privacy : 'SELF_ONLY',
      duet: true,
      stitch: true,
      comment: true,
      autoAddMusic: 'no',
      brand_content_toggle: false,
      brand_organic_toggle: false,
      video_made_with_ai: false,
      content_posting_method: method,
    };
  }
  return { __type: provider };
}

async function publishExportToPostiz(payload) {
  const cfg = await getPostizConfig();
  if (!cfg.configured) {
    throw new Error('Postiz API key not configured yet. Click "Postiz" in the top bar to connect.');
  }
  const exportPath = path.resolve(String(payload.exportPath || ''));
  if (!isPathInside(EXPORTS_DIR, exportPath) || !fs.existsSync(exportPath)) {
    throw new HttpError(400, 'Exported MP4 file not found. Export your video first.');
  }
  const channels = Array.isArray(payload.channels) ? payload.channels.filter((c) => c?.id && c?.provider) : [];
  if (!channels.length) {
    throw new Error('Select at least one channel to publish to.');
  }

  const stat = await fsp.stat(exportPath);
  const meta = await probeMedia(exportPath);
  const approxBitrateMbps = meta.durationMs > 0 ? (stat.size * 8) / (meta.durationMs / 1000) / 1_000_000 : 0;
  const needsIgTranscode = meta.width > 1920 || stat.size > 280 * 1024 * 1024 || approxBitrateMbps > 24;
  console.log(`[Postiz] Starting publish: file=${path.basename(exportPath)} (${(stat.size / 1048576).toFixed(1)} MB, ${meta.width}x${meta.height}, ${approxBitrateMbps.toFixed(1)} Mbps) -> ${channels.map((c) => c.provider).join(', ')} (mode=${payload.mode || 'draft'})`);

  const isIgProvider = (p) => p === 'instagram' || p === 'instagram-standalone';
  const hasIg = channels.some((c) => isIgProvider(c.provider));
  const hasNonIg = channels.some((c) => !isIgProvider(c.provider));

  let masterMedia = null;
  let igMedia = null;
  let igTempPath = null;
  let instagramTranscoded = false;

  const apiBase = await resolveFastPostizApiBase(cfg);
  try {
    if (hasNonIg || (hasIg && !needsIgTranscode)) {
      console.log(`[Postiz] Uploading master MP4 to ${apiBase}/api/public/v1/upload ...`);
      masterMedia = await uploadVideoToPostiz(cfg, exportPath, path.basename(exportPath), apiBase);
      console.log(`[Postiz] Master uploaded: id=${masterMedia.id} path=${masterMedia.path}`);
    }
    if (hasIg) {
      if (needsIgTranscode) {
        console.log('[Postiz] Transcoding 1080p/18Mbps Instagram-compliant copy...');
        igTempPath = path.join(os.tmpdir(), `cutrig_ig_${Date.now().toString(36)}.mp4`);
        await transcodeForInstagram(exportPath, igTempPath);
        igMedia = await uploadVideoToPostiz(cfg, igTempPath, path.basename(exportPath, '.mp4') + '_ig1080p.mp4', apiBase);
        instagramTranscoded = true;
        console.log(`[Postiz] IG copy uploaded: id=${igMedia.id} path=${igMedia.path}`);
      } else {
        igMedia = masterMedia;
      }
    }

    const mode = ['now', 'draft', 'schedule'].includes(payload.mode) ? payload.mode : 'now';
    const postDate = mode === 'schedule' && payload.scheduledDate
      ? new Date(payload.scheduledDate).toISOString()
      : new Date(Date.now() + 5 * 60 * 1000).toISOString();

    const postEntries = channels.map((ch) => {
      const media = isIgProvider(ch.provider) ? igMedia : masterMedia;
      const maxChars = (isIgProvider(ch.provider) || ch.provider.startsWith('tiktok')) ? 2180 : 4950;
      const content = clampText(ch.content || ch.title || 'New Short', maxChars);
      return {
        integration: { id: ch.id },
        value: [
          {
            content,
            image: [{ id: media.id, path: media.path }],
          },
        ],
        settings: buildPostizSettings(ch.provider, ch, payload),
      };
    });

    const resp = await fetch(`${apiBase}/api/public/v1/posts`, {
      method: 'POST',
      headers: {
        Authorization: cfg.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: mode,
        date: postDate,
        shortLink: false,
        tags: [],
        posts: postEntries,
      }),
    });

    const resText = await resp.text();
    let resJson = {};
    try { resJson = JSON.parse(resText); } catch {}
    if (!resp.ok) {
      const msg = resJson?.message || resJson?.error || resJson?.msg || resText.slice(0, 300);
      console.error(`[Postiz] Publish failed (${resp.status}):`, msg);
      throw new Error(`Postiz publish failed (${resp.status}): ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
    }
    console.log(`[Postiz] Publish success! mode=${mode} channels=${channels.length}`);

    return {
      ok: true,
      mode,
      channelCount: channels.length,
      instagramTranscoded,
      postizUrl: cfg.baseUrl,
      result: resJson,
    };
  } finally {
    if (igTempPath) {
      await fsp.rm(igTempPath, { force: true }).catch(() => {});
    }
  }
}

const server = http.createServer(async (req, res) => {
  try {
    // Localhost DNS-rebinding & cross-site CSRF protection
    if (!isAllowedLocalHost(req.headers.host, PORT)) {
      return sendJson(res, 403, { error: 'Forbidden host header' });
    }
    if (!isAllowedLocalOrigin(req.headers.origin, req.headers['sec-fetch-site'], PORT)) {
      return sendJson(res, 403, { error: 'Cross-site requests are forbidden' });
    }

    const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = urlObj.pathname;

    // Require application/json on JSON API mutations (blocks text/plain simple-request CSRF)
    if (
      pathname.startsWith('/api/') &&
      (req.method === 'POST' || req.method === 'PUT') &&
      pathname !== '/api/upload/video' &&
      pathname !== '/api/upload/overlay' &&
      req.headers['content-length'] !== '0'
    ) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (ct && !ct.includes('application/json')) {
        return sendJson(res, 415, { error: 'Content-Type must be application/json' });
      }
    }

    // ---- API Routes ----
    if (pathname === '/api/health' && req.method === 'GET') {
      const hasKey = Boolean(await getGeminiApiKey());
      const postizCfg = await getPostizConfig();
      const detectedClis = {
        antigravity: Boolean(findCliBin('agy')),
        claude: Boolean(findCliBin('claude')),
        codex: Boolean(findCliBin('codex')),
        opencode: Boolean(findCliBin('opencode')),
      };
      return sendJson(res, 200, {
        ok: true,
        whisperxReady: WHISPERX_PYTHON === 'python3' || fs.existsSync(WHISPERX_PYTHON),
        agyReady: detectedClis.antigravity,
        detectedClis,
        geminiConfigured: hasKey,
        colab: getColabInfo(),
        postizConfigured: postizCfg.configured,
        postizUrl: postizCfg.baseUrl,
        activeSkills: loadActiveEditorialSkills().map((s) => s.name),
        paths: STUDIO_PATHS,
        studioRoot: STUDIO_ROOT,
      });
    }

    if (pathname === '/api/colab/status' && req.method === 'GET') {
      return sendJson(res, 200, getColabInfo());
    }

    if (pathname === '/api/colab/check' && req.method === 'POST') {
      const status = await checkColabAuth();
      return sendJson(res, 200, status);
    }

    if (pathname === '/api/settings/paths' && req.method === 'GET') {
      return sendJson(res, 200, {
        paths: STUDIO_PATHS,
        saved: loadSavedPathsConfig(),
        defaults: {
          dataDir: STUDIO_ROOT,
          inboxDir: path.join(STUDIO_ROOT, 'inbox'),
          overlaysDir: path.join(STUDIO_ROOT, 'overlays'),
          projectsDir: path.join(STUDIO_ROOT, 'projects'),
          exportsDir: path.join(STUDIO_ROOT, 'exports'),
          volumesDir: defaultVolumesRoot(),
          skillsDir: path.join(STUDIO_ROOT, 'skills'),
        },
      });
    }

    if (pathname === '/api/settings/paths' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.reset) {
        await fsp.rm(PATHS_CONFIG_FILE, { force: true }).catch(() => {});
      } else {
        const clean = {};
        for (const k of ['dataDir', 'inboxDir', 'overlaysDir', 'projectsDir', 'exportsDir', 'volumesDir', 'skillsDir']) {
          const val = String(body[k] || '').trim();
          if (val) clean[k] = val;
        }
        await fsp.writeFile(PATHS_CONFIG_FILE, JSON.stringify(clean, null, 2), { mode: 0o600 });
      }
      const next = refreshStudioPaths();
      return sendJson(res, 200, { ok: true, paths: next });
    }

    if (pathname === '/api/postiz/config' && req.method === 'GET') {
      const cfg = await getPostizConfig();
      return sendJson(res, 200, { configured: cfg.configured, baseUrl: cfg.baseUrl, lanUrl: cfg.lanUrl });
    }

    if (pathname === '/api/postiz/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const saved = await savePostizConfig({ baseUrl: body.baseUrl, lanUrl: body.lanUrl, apiKey: body.apiKey });
      let channels = [];
      let warning = null;
      if (saved.configured) {
        try {
          channels = await fetchPostizIntegrations(saved);
        } catch (err) {
          warning = err.message;
        }
      }
      return sendJson(res, 200, {
        ok: !warning,
        configured: saved.configured,
        baseUrl: saved.baseUrl,
        channels,
        warning,
      });
    }

    if (pathname === '/api/postiz/channels' && req.method === 'GET') {
      const cfg = await getPostizConfig();
      if (!cfg.configured) {
        return sendJson(res, 200, { configured: false, baseUrl: cfg.baseUrl, channels: [] });
      }
      try {
        const channels = await fetchPostizIntegrations(cfg);
        return sendJson(res, 200, { configured: true, baseUrl: cfg.baseUrl, channels });
      } catch (err) {
        return sendJson(res, 502, { configured: true, baseUrl: cfg.baseUrl, channels: [], error: err.message });
      }
    }

    if (pathname === '/api/postiz/publish' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = await publishExportToPostiz(body);
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/exports/latest' && req.method === 'GET') {
      const entries = await fsp.readdir(EXPORTS_DIR).catch(() => []);
      const mp4s = [];
      for (const name of entries) {
        if (!name.toLowerCase().endsWith('.mp4')) continue;
        const full = path.join(EXPORTS_DIR, name);
        const st = await fsp.stat(full).catch(() => null);
        if (st) mp4s.push({ name, full, mtimeMs: st.mtimeMs, sizeBytes: st.size });
      }
      mp4s.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (!mp4s.length) return sendJson(res, 200, { latest: null });
      const top = mp4s[0];
      const meta = await probeMedia(top.full).catch(() => ({ width: 1080, height: 1920, durationMs: 0 }));

      // Also attach matching project's saved AI Director postCopy so "Publish Last" always preserves
      // per-platform titles, captions & hashtags even right after a browser refresh!
      let matchedCopy = null;
      let matchedProjectName = null;
      let matchedProjectId = null;
      try {
        const allProjs = await listProjects();
        const bestProj = allProjs.find((pr) => pr.name && top.name.startsWith(pr.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 24)))
          || allProjs[0];
        if (bestProj) {
          const fullProj = await loadProject(bestProj.id);
          if (fullProj?.aiDirector?.postCopy) {
            matchedCopy = fullProj.aiDirector.postCopy;
            matchedProjectName = fullProj.name;
            matchedProjectId = fullProj.id;
          } else {
            // Fall back to newest project that actually has AI Director postCopy
            for (const pr of allProjs) {
              const fp = await loadProject(pr.id).catch(() => null);
              if (fp?.aiDirector?.postCopy) {
                matchedCopy = fp.aiDirector.postCopy;
                matchedProjectName = fp.name;
                matchedProjectId = fp.id;
                break;
              }
            }
          }
        }
      } catch {}

      return sendJson(res, 200, {
        latest: {
          path: top.full,
          filename: top.name,
          url: `/media/exports/${encodeURIComponent(top.name)}`,
          sizeBytes: top.sizeBytes,
          width: meta.width,
          height: meta.height,
          durationMs: meta.durationMs,
          projectId: matchedProjectId,
          projectName: matchedProjectName,
          postCopy: matchedCopy,
        },
      });
    }

    if (pathname === '/api/settings/gemini-key' && req.method === 'POST') {
      const body = await readJsonBody(req);
      await saveGeminiApiKey(body.apiKey || '');
      return sendJson(res, 200, { ok: true, geminiConfigured: Boolean(await getGeminiApiKey()) });
    }

    if (pathname === '/api/gemini/models' && req.method === 'GET') {
      const models = await listLiveGeminiModels();
      return sendJson(res, 200, models);
    }

    if ((pathname === '/api/dji/scan' || pathname === '/api/camera/scan') && req.method === 'GET') {
      const scan = await scanDjiVolumes();
      return sendJson(res, 200, scan);
    }

    if ((pathname === '/api/dji/eject' || pathname === '/api/camera/eject') && req.method === 'POST') {
      const body = await readJsonBody(req);
      const scan = await scanDjiVolumes();
      const targetPaths = body.volumePath
        ? [String(body.volumePath)]
        : scan.volumes.map((v) => v.path);
      const allowed = new Set(scan.volumes.map((v) => v.path));
      const volPrefix = STUDIO_PATHS.volumesDir.endsWith(path.sep) ? STUDIO_PATHS.volumesDir : STUDIO_PATHS.volumesDir + path.sep;
      const validTargets = targetPaths.filter((p) => allowed.has(p) && p.startsWith(volPrefix));
      if (!validTargets.length) {
        return sendJson(res, 400, { error: 'No mounted camera or SD card found to eject.' });
      }
      const ejected = [];
      for (const volPath of validTargets) {
        try {
          if (process.platform === 'darwin') {
            await execFileAsync('diskutil', ['eject', volPath], { timeout: 15_000 });
          } else {
            await execFileAsync('umount', [volPath], { timeout: 15_000 });
          }
          ejected.push(path.basename(volPath));
        } catch (err) {
          const msg = (err.stderr || err.stdout || err.message || 'Could not eject volume').trim();
          return sendJson(res, 409, { error: `Could not eject ${path.basename(volPath)}: ${msg}` });
        }
      }
      return sendJson(res, 200, { ok: true, ejected });
    }

    if ((pathname === '/api/dji/import' || pathname === '/api/camera/import') && req.method === 'POST') {
      const body = await readJsonBody(req);
      const srcPath = path.resolve(String(body.fullPath || ''));
      const volPrefix = STUDIO_PATHS.volumesDir.endsWith(path.sep) ? STUDIO_PATHS.volumesDir : STUDIO_PATHS.volumesDir + path.sep;
      if (!srcPath.startsWith(volPrefix) || !fs.existsSync(srcPath)) {
        return sendJson(res, 400, { error: 'Invalid or disconnected camera/SD card file path.' });
      }
      const showCaptions = typeof body.showCaptions === 'boolean' ? body.showCaptions : undefined;
      const job = startCameraImportJob(srcPath, { showCaptions });
      return sendJson(res, 200, { job });
    }

    if (pathname === '/api/upload/video' && req.method === 'POST') {
      const origName = decodeURIComponent(req.headers['x-filename'] || 'clip.mp4');
      const ext = path.extname(origName) || '.mp4';
      const stem = path.basename(origName, ext).replace(/[^a-zA-Z0-9_-]+/g, '_');
      const destName = `${stem}_${Date.now().toString(36)}${ext}`;
      const destPath = path.join(INBOX_DIR, destName);
      await readRawBodyToFile(req, destPath);
      const rawShowCap = req.headers['x-show-captions'];
      const showCaptions = rawShowCap === 'true' ? true : rawShowCap === 'false' ? false : undefined;
      const project = await createProjectFromVideoFile(destPath, origName, 'local', { showCaptions });
      return sendJson(res, 200, { project });
    }

    if (pathname === '/api/upload/overlay' && req.method === 'POST') {
      const origName = decodeURIComponent(req.headers['x-filename'] || 'overlay.png');
      const ext = path.extname(origName).toLowerCase() || '.png';
      const stem = path.basename(origName, ext).replace(/[^a-zA-Z0-9_-]+/g, '_');
      const destName = `${stem}_${Date.now().toString(36)}${ext}`;
      const destPath = path.join(OVERLAYS_DIR, destName);
      await readRawBodyToFile(req, destPath);
      const isVideo = ['.mp4', '.mov', '.m4v', '.webm'].includes(ext);
      const meta = await probeMedia(destPath);
      return sendJson(res, 200, {
        filePath: destPath,
        url: `/media/overlays/${encodeURIComponent(destName)}`,
        name: origName,
        mediaType: isVideo ? 'video' : 'image',
        width: meta.width,
        height: meta.height,
        durationMs: isVideo ? Math.max(500, meta.durationMs) : 0,
      });
    }

    if (pathname === '/api/projects' && req.method === 'GET') {
      return sendJson(res, 200, { projects: await listProjects() });
    }

    const projMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projMatch) {
      const projectId = validateProjectId(projMatch[1]);
      if (req.method === 'GET') {
        return sendJson(res, 200, { project: await loadProject(projectId) });
      }
      if (req.method === 'PUT') {
        const patch = sanitizeProjectPatch(await readJsonBody(req, 10 * 1024 * 1024));
        const existing = await loadProject(projectId);
        const merged = { ...existing, ...patch, id: existing.id };
        await saveProject(merged);
        return sendJson(res, 200, { project: merged });
      }
      if (req.method === 'DELETE') {
        const targetDir = path.join(PROJECTS_DIR, projectId);
        if (!isPathInside(PROJECTS_DIR, targetDir)) {
          return sendJson(res, 400, { error: 'Invalid project path' });
        }
        await fsp.rm(targetDir, { recursive: true, force: true });
        return sendJson(res, 200, { ok: true });
      }
    }

    const txMatch = /^\/api\/projects\/([^/]+)\/transcribe$/.exec(pathname);
    if (txMatch && req.method === 'POST') {
      const projectId = validateProjectId(txMatch[1]);
      const body = await readJsonBody(req);
      const project = await loadProject(projectId);
      const model = validateWhisperModel(body.model || 'large-v3');
      const job = startTranscriptionJob(project, model, {
        engine: body.engine || 'local',
        gpu: body.gpu || 'T4',
      });
      return sendJson(res, 200, { job });
    }

    const aiMatch = /^\/api\/projects\/([^/]+)\/ai-director$/.exec(pathname);
    if (aiMatch && req.method === 'POST') {
      const projectId = validateProjectId(aiMatch[1]);
      const body = await readJsonBody(req);
      const project = await loadProject(projectId);
      const defaultCli = findCliBin('agy') ? 'antigravity' : findCliBin('claude') ? 'claude' : findCliBin('codex') ? 'codex' : findCliBin('opencode') ? 'opencode' : 'gemini_api';
      const provider = body.provider || defaultCli;
      const director = provider === 'gemini_api'
        ? await runGeminiDirector(project, body.model || '')
        : await runHeadlessCliDirector(project, provider, {
            effort: body.effort || 'low',
            opencodeModel: body.opencodeModel || '',
            customCliCmd: body.customCliCmd || '',
          });
      return sendJson(res, 200, { aiDirector: director });
    }

    const expMatch = /^\/api\/projects\/([^/]+)\/export$/.exec(pathname);
    if (expMatch && req.method === 'POST') {
      const projectId = validateProjectId(expMatch[1]);
      const payload = await readJsonBody(req, 250 * 1024 * 1024);
      const project = await loadProject(projectId);
      const job = await startExportJob(project, payload);
      return sendJson(res, 200, { job });
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
    if (jobMatch && req.method === 'GET') {
      const jobId = safeDecodeUriComponent(jobMatch[1]);
      if (!jobId) return sendJson(res, 400, { error: 'Invalid job ID' });
      const job = jobs.get(jobId);
      if (!job) return sendJson(res, 404, { error: 'Job not found' });
      return sendJson(res, 200, { job });
    }

    if (pathname === '/api/reveal' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const target = path.resolve(String(body.path || ''));
      const allowedRoots = [STUDIO_ROOT, STUDIO_PATHS.dataDir, EXPORTS_DIR, INBOX_DIR, PROJECTS_DIR, OVERLAYS_DIR];
      if (allowedRoots.some((r) => isPathInside(r, target)) && fs.existsSync(target)) {
        if (process.platform === 'darwin') {
          await execFileAsync('open', ['-R', target]);
        } else {
          await execFileAsync('xdg-open', [path.dirname(target)]);
        }
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 400, { error: 'Invalid path' });
    }

    // ---- Media & Thumbnail Streaming ----
    if (pathname.startsWith('/media/inbox/')) {
      const decoded = safeDecodeUriComponent(pathname.slice('/media/inbox/'.length));
      if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
      return streamFileWithRange(req, res, path.join(INBOX_DIR, path.basename(decoded)));
    }
    if (pathname.startsWith('/media/overlays/')) {
      const decoded = safeDecodeUriComponent(pathname.slice('/media/overlays/'.length));
      if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
      return streamFileWithRange(req, res, path.join(OVERLAYS_DIR, path.basename(decoded)));
    }
    if (pathname.startsWith('/media/exports/')) {
      const decoded = safeDecodeUriComponent(pathname.slice('/media/exports/'.length));
      if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
      return streamFileWithRange(req, res, path.join(EXPORTS_DIR, path.basename(decoded)));
    }
    if (pathname.startsWith('/thumbs/')) {
      const decoded = safeDecodeUriComponent(pathname.slice('/thumbs/'.length));
      if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
      return streamFileWithRange(req, res, path.join(THUMBS_DIR, path.basename(decoded)));
    }

    // ---- Static Frontend Assets ----
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safeStatic = path.resolve(PUBLIC_DIR, relPath);
    if (isPathInside(PUBLIC_DIR, safeStatic) && fs.existsSync(safeStatic) && fs.statSync(safeStatic).isFile()) {
      return streamFileWithRange(req, res, safeStatic);
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) console.error('[CutRig Server Error]', err);
    sendJson(res, status, { error: err.message || 'Internal server error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`CutRig running at http://${HOST}:${PORT}`);
  console.log(`Workspace: ${STUDIO_ROOT}`);
});
