/**
 * CutRig — Media Probing, HTTP 206 Streaming, Camera/SD Scanning & Local FFmpeg Helpers
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { STUDIO_ROOT, getStudioPaths } from './paths.mjs';
import { isPathInside } from './security.mjs';

const execFileAsync = promisify(execFile);
const probeCache = new Map();
const MAX_PROBE_CACHE = 256;

export function getMimeType(filePath) {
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

export async function streamFileWithRange(req, res, filePath) {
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
  const isHead = req.method === 'HEAD';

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
    if (isHead) {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(filePath, { start, end }), res, () => {});
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    if (isHead) {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(filePath), res, () => {});
  }
}

export async function probeMedia(filePath) {
  let cacheKey = null;
  try {
    const st = await fsp.stat(filePath);
    cacheKey = `${path.resolve(filePath)}:${st.size}:${Math.round(st.mtimeMs)}`;
    const cached = probeCache.get(cacheKey);
    if (cached) return { ...cached };
  } catch {
    // let ffprobe produce the canonical error below
  }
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
  const info = {
    width,
    height,
    durationMs,
    sizeBytes,
    codec: String(stream.codec_name || ''),
    pixFmt,
    is10Bit,
    likelyDLogM: is10Bit && String(stream.color_transfer || '') === '',
  };
  if (cacheKey) {
    if (probeCache.size >= MAX_PROBE_CACHE) {
      const oldest = probeCache.keys().next().value;
      if (oldest) probeCache.delete(oldest);
    }
    probeCache.set(cacheKey, info);
  }
  return { ...info };
}

export async function probeAudioCodec(filePath) {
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

export function streamCopyWithProgress(srcPath, destPath, totalBytes, onProgress) {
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

export function remuxCameraClipWithProgress(srcPath, destPath, durationMs, onProgress) {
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
    child.stderr.on('data', (c) => {
      stderrBuf += c.toString('utf8');
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(stderrBuf.trim().slice(-400) || `ffmpeg remux exited ${code}`));
      resolve();
    });
  });
}

export async function ensureThumbnail(videoPath) {
  const { thumbsDir } = getStudioPaths();
  const hash = crypto.createHash('sha1').update(`${videoPath}`).digest('hex').slice(0, 14);
  const thumbPath = path.join(thumbsDir, `${hash}.jpg`);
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

export async function scanDjiVolumes({ probeClips = true } = {}) {
  const studioPaths = getStudioPaths();
  const { volumesDir, dataDir } = studioPaths;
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
    // Reject symlinks escaping volumesDir (e.g. /Volumes/Macintosh HD -> /) and volumes hosting CutRig itself
    if (!isPathInside(volumesDir, volPath)) continue;
    if (isPathInside(volPath, STUDIO_ROOT) || isPathInside(volPath, dataDir)) continue;
    const dcimPath = path.join(volPath, 'DCIM');
    const sonyClipPath = path.join(volPath, 'PRIVATE', 'M4ROOT', 'CLIP');
    const mpRootPath = path.join(volPath, 'MP_ROOT');

    // Support USB-C cameras & SD cards: DCIM/*, Sony M4ROOT/CLIP, MP_ROOT, or root MP4/MOV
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

  result.clips.sort((a, b) => b.mtimeMs - a.mtimeMs);
  result.clips = result.clips.slice(0, 16);

  if (probeClips) {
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
  }

  return result;
}

export async function detectSilencesLocal(videoPath, durationMs) {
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

export async function extractAudioMp3Local(videoPath, outMp3) {
  await execFileAsync('ffmpeg', [
    '-v', 'error', '-y',
    '-i', videoPath,
    '-vn', '-ac', '1', '-ar', '16000',
    '-c:a', 'libmp3lame', '-b:a', '64k',
    outMp3,
  ], { timeout: 180000 });
}
