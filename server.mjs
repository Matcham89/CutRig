#!/usr/bin/env node
/**
 * CutRig — Local-First Video Editor HTTP Server & Job Orchestrator (Node 22, zero npm dependencies)
 *
 * Modular architecture:
 * - lib/paths.mjs        — configurable storage, drive mounts, and CLI discovery
 * - lib/security.mjs     — Host/Origin CSRF guards, path boundary checks, payload validation
 * - lib/media.mjs        — FFprobe, thumbnails, HTTP 206 streaming, camera/SD scan & remux
 * - lib/ai-director.mjs  — Markdown skill loader + headless CLI (agy/claude/codex/opencode/custom) & Gemini API
 * - lib/postiz.mjs       — optional Postiz publishing + Instagram compliance transcoding
 * - workers/colab-worker.mjs — optional ephemeral Google Colab GPU job runner
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

import {
  STUDIO_ROOT,
  PUBLIC_DIR,
  PATHS_CONFIG_FILE,
  TRANSCRIBE_SCRIPT,
  EXPORTER_SCRIPT,
  COLAB_WHISPERX_SCRIPT,
  defaultVolumesRoot,
  loadSavedPathsConfig,
  getStudioPaths,
  refreshStudioPaths,
  validateStudioPathsConfig,
  resolveWhisperxPython,
  findCliBin,
} from './lib/paths.mjs';
import {
  HttpError,
  ALLOWED_VIDEO_EXTS,
  ALLOWED_OVERLAY_EXTS,
  isPathInside,
  validateProjectId,
  safeDecodeUriComponent,
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  sanitizeProjectPatch,
  validateWhisperModel,
} from './lib/security.mjs';
import {
  streamFileWithRange,
  probeMedia,
  probeAudioCodec,
  streamCopyWithProgress,
  remuxCameraClipWithProgress,
  ensureThumbnail,
  scanDjiVolumes,
  detectSilencesLocal,
  extractAudioMp3Local,
} from './lib/media.mjs';
import {
  getGeminiApiKey,
  saveGeminiApiKey,
  listLiveGeminiModels,
  loadActiveEditorialSkills,
  runHeadlessCliDirector,
  runGeminiDirector,
} from './lib/ai-director.mjs';
import {
  getPostizConfig,
  savePostizConfig,
  fetchPostizIntegrations,
  publishExportToPostiz,
} from './lib/postiz.mjs';
import {
  getColabInfo,
  checkColabAuth,
  runColabJob,
  ALLOWED_COLAB_GPUS,
} from './workers/colab-worker.mjs';
import { groupWordsIntoCues, formatSrt } from './public/timeline.js';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.CUTRIG_PORT || process.env.SHORTCAP_PORT || 4173);
const HOST = '127.0.0.1';
const WHISPERX_PYTHON = resolveWhisperxPython();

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
        throw new HttpError(413, 'Uploaded file exceeds 4 GB limit');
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

// ---- Project Storage ----

function projectJsonPath(projectId) {
  const safeId = validateProjectId(projectId);
  return path.join(getStudioPaths().projectsDir, safeId, 'project.json');
}

async function loadProject(projectId) {
  const p = projectJsonPath(projectId);
  const raw = await fsp.readFile(p, 'utf8');
  const proj = JSON.parse(raw);
  const { inboxDir, overlaysDir } = getStudioPaths();
  // Relocate videoPath/overlay paths seamlessly if the data folder was moved or renamed
  if (proj.videoPath && !fs.existsSync(proj.videoPath)) {
    const candidate = path.join(inboxDir, proj.videoFile || path.basename(proj.videoPath));
    if (fs.existsSync(candidate)) proj.videoPath = candidate;
  }
  if (Array.isArray(proj.overlays)) {
    for (const ov of proj.overlays) {
      if (ov.filePath && !fs.existsSync(ov.filePath)) {
        const candidate = path.join(overlaysDir, path.basename(ov.filePath));
        if (fs.existsSync(candidate)) ov.filePath = candidate;
      }
    }
  }
  return proj;
}

async function saveProject(project) {
  const safeId = validateProjectId(project.id);
  const dir = path.join(getStudioPaths().projectsDir, safeId);
  await fsp.mkdir(dir, { recursive: true });
  project.updatedAt = Date.now();
  const targetPath = projectJsonPath(safeId);
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(project, null, 2), 'utf8');
  await fsp.rename(tmpPath, targetPath);
  return project;
}

async function saveAiDirectorAtomic(projectWithDirector) {
  const latest = await loadProject(projectWithDirector.id).catch(() => projectWithDirector);
  latest.aiDirector = projectWithDirector.aiDirector;
  return saveProject(latest);
}

async function listProjects() {
  let dirs = [];
  try {
    dirs = await fsp.readdir(getStudioPaths().projectsDir, { withFileTypes: true });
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

// ---- Async Jobs (Camera Import, Transcription, Export) ----

function startCameraImportJob(srcPath, options = {}) {
  for (const existing of jobs.values()) {
    if (existing.type === 'import' && existing.srcPath === srcPath && existing.status === 'running') {
      return existing;
    }
  }
  const origName = path.basename(srcPath);
  const rawExt = path.extname(origName).toLowerCase();
  const safeExt = ALLOWED_VIDEO_EXTS.has(rawExt) ? rawExt : '.mp4';
  const stem = path.basename(origName, path.extname(origName)).replace(/[^a-zA-Z0-9_-]+/g, '_');
  const stamp = Date.now().toString(36);
  const inboxDir = getStudioPaths().inboxDir;
  let finalDestPath = path.join(inboxDir, `${stem}_${stamp}${safeExt}`);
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
      // Sony XAVC stores PCM audio in MP4 which browsers play silently;
      // lossless-video remux (-c:v copy -c:a aac) writes once and fixes playback!
      if (audioCodec.startsWith('pcm_')) {
        finalDestPath = path.join(inboxDir, `${stem}_${stamp}.mp4`);
        job.stage = 'importing_remux_aac';
        await remuxCameraClipWithProgress(srcPath, finalDestPath, meta.durationMs || 0, (pct) => {
          job.progress = Math.max(0.02, Math.min(0.92, pct * 0.92));
          job.copiedBytes = Math.round(job.totalBytes * pct);
        });
      } else {
        job.stage = 'copying';
        await streamCopyWithProgress(srcPath, finalDestPath, job.totalBytes, (copied, total) => {
          job.copiedBytes = copied;
          if (total > 0) job.progress = Math.max(0.02, Math.min(0.92, (copied / total) * 0.92));
        });
      }
      job.stage = 'creating_project';
      job.progress = 0.95;
      const project = await createProjectFromVideoFile(finalDestPath, origName, 'camera_sd', options);
      job.project = project;
      job.progress = 1.0;
      job.stage = 'done';
      job.status = 'done';
      job.finishedAt = Date.now();
    } catch (err) {
      await fsp.rm(finalDestPath, { force: true }).catch(() => {});
      job.status = 'error';
      job.finishedAt = Date.now();
      job.error = err.message || 'Camera/SD import failed';
    }
  })();

  return job;
}

function startTranscriptionJob(project, modelName = 'large-v3', options = {}) {
  const safeModel = validateWhisperModel(modelName);
  const engine = options.engine === 'colab' ? 'colab' : 'local';
  const gpu = ALLOWED_COLAB_GPUS.has(String(options.gpu || 'T4').toUpperCase())
    ? String(options.gpu || 'T4').toUpperCase()
    : 'T4';
  const jobId = makeId('tx');
  const outPath = path.join(getStudioPaths().projectsDir, validateProjectId(project.id), 'transcript.json');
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
            WHISPER_MODEL: safeModel,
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
          model: safeModel,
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
        freshProj.cues = groupWordsIntoCues(freshProj.rawWords, freshProj.style?.maxWordsPerCue || 4);
        await saveProject(freshProj);

        job.status = 'done';
        job.finishedAt = Date.now();
        job.stage = 'done';
        job.progress = 1.0;
        job.wordCount = freshProj.rawWords.length;
        job.gpuName = payload.gpu;
      } catch (err) {
        job.status = 'error';
        job.finishedAt = Date.now();
        job.error = err.message || 'Colab Whisper job failed';
      } finally {
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    })();
    return job;
  }

  const pythonBin = fs.existsSync(WHISPERX_PYTHON) ? WHISPERX_PYTHON : 'python3';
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
    if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
  });

  child.on('close', async (code) => {
    if (code !== 0) {
      job.status = 'error';
      job.finishedAt = Date.now();
      job.error = stderrBuf.trim().slice(-600) || `WhisperX exited with code ${code}`;
      return;
    }
    try {
      const data = JSON.parse(await fsp.readFile(outPath, 'utf8'));
      const freshProj = await loadProject(project.id);
      freshProj.rawWords = data.words || [];
      freshProj.speechRanges = data.speechRanges || [];
      freshProj.cues = groupWordsIntoCues(freshProj.rawWords, freshProj.style?.maxWordsPerCue || 4);
      await saveProject(freshProj);
      job.status = 'done';
      job.finishedAt = Date.now();
      job.progress = 1.0;
      job.wordCount = freshProj.rawWords.length;
    } catch (err) {
      job.status = 'error';
      job.finishedAt = Date.now();
      job.error = err.message;
    }
  });

  return job;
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
      const { exportsDir, overlaysDir } = getStudioPaths();
      const safeName = project.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'short';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const outMp4 = path.join(exportsDir, `${safeName}_${stamp}.mp4`);
      const outSrt = path.join(exportsDir, `${safeName}_${stamp}.srt`);

      const captionFrames = [];
      const incomingFrames = Array.isArray(payload.captionFrames) ? payload.captionFrames : [];
      for (let i = 0; i < incomingFrames.length; i++) {
        const f = incomingFrames[i];
        const b64 = String(f.pngDataUrl || '').replace(/^data:image\/png;base64,/, '');
        if (!b64) continue;
        const pngPath = path.join(workDir, `cap_${String(i).padStart(4, '0')}.png`);
        await fsp.writeFile(pngPath, Buffer.from(b64, 'base64'));
        captionFrames.push({ file: pngPath, startMs: f.startMs, endMs: f.endMs });
      }

      const remappedOverlays = (payload.remappedOverlays || []).map((ov) => {
        const candidate = ov.filePath
          ? path.resolve(String(ov.filePath))
          : path.join(overlaysDir, path.basename(safeDecodeUriComponent(ov.url || '') || ''));
        return {
          ...ov,
          filePath: isPathInside(overlaysDir, candidate) ? candidate : '',
        };
      });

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
      child.stderr.on('data', (c) => {
        stderrBuf += c.toString('utf8');
        if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
      });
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

      try {
        const freshProj = await loadProject(project.id);
        freshProj.lastExport = {
          path: outMp4,
          filename: path.basename(outMp4),
          url: job.outputUrl,
          exportedAt: Date.now(),
        };
        await saveProject(freshProj);
      } catch {
        // ignore if project was deleted during export
      }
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

// ---- HTTP Server Factory ----

export function createAppServer(port = PORT) {
  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const activePort = (addr && typeof addr === 'object' && addr.port) ? addr.port : port;

      if (!isAllowedLocalHost(req.headers.host, activePort)) {
        return sendJson(res, 403, { error: 'Forbidden host header' });
      }
      if (!isAllowedLocalOrigin(req.headers.origin, req.headers['sec-fetch-site'], activePort)) {
        return sendJson(res, 403, { error: 'Cross-site requests are forbidden' });
      }

      const urlObj = new URL(req.url, `http://${HOST}:${activePort}`);
      const pathname = urlObj.pathname;

      const hasBody = (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
        Boolean(req.headers['transfer-encoding']);
      if (
        pathname.startsWith('/api/') &&
        (req.method === 'POST' || req.method === 'PUT') &&
        pathname !== '/api/upload/video' &&
        pathname !== '/api/upload/overlay' &&
        hasBody
      ) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (!ct.includes('application/json')) {
          return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        }
      }

      const paths = getStudioPaths();

      // ---- Health, Settings, Colab & Postiz ----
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
          paths,
          studioRoot: STUDIO_ROOT,
        });
      }

      if (pathname === '/api/colab/status' && req.method === 'GET') {
        return sendJson(res, 200, getColabInfo());
      }
      if (pathname === '/api/colab/check' && req.method === 'POST') {
        return sendJson(res, 200, await checkColabAuth());
      }

      if (pathname === '/api/settings/paths' && req.method === 'GET') {
        return sendJson(res, 200, {
          paths,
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
          try {
            validateStudioPathsConfig(clean);
          } catch (err) {
            throw new HttpError(400, `Configured path is not writable: ${err.message}`);
          }
          await fsp.writeFile(PATHS_CONFIG_FILE, JSON.stringify(clean, null, 2), { mode: 0o600 });
          await fsp.chmod(PATHS_CONFIG_FILE, 0o600).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, paths: refreshStudioPaths() });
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
          try { channels = await fetchPostizIntegrations(saved); } catch (err) { warning = err.message; }
        }
        return sendJson(res, 200, { ok: !warning, configured: saved.configured, baseUrl: saved.baseUrl, channels, warning });
      }
      if (pathname === '/api/postiz/channels' && req.method === 'GET') {
        const cfg = await getPostizConfig();
        if (!cfg.configured) return sendJson(res, 200, { configured: false, baseUrl: cfg.baseUrl, channels: [] });
        try {
          return sendJson(res, 200, { configured: true, baseUrl: cfg.baseUrl, channels: await fetchPostizIntegrations(cfg) });
        } catch (err) {
          return sendJson(res, 502, { configured: true, baseUrl: cfg.baseUrl, channels: [], error: err.message });
        }
      }
      if (pathname === '/api/postiz/publish' && req.method === 'POST') {
        return sendJson(res, 200, await publishExportToPostiz(await readJsonBody(req)));
      }

      if (pathname === '/api/exports/latest' && req.method === 'GET') {
        const entries = await fsp.readdir(paths.exportsDir).catch(() => []);
        const mp4s = [];
        for (const name of entries) {
          if (!name.toLowerCase().endsWith('.mp4')) continue;
          const full = path.join(paths.exportsDir, name);
          const st = await fsp.stat(full).catch(() => null);
          if (st) mp4s.push({ name, full, mtimeMs: st.mtimeMs, sizeBytes: st.size });
        }
        mp4s.sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (!mp4s.length) return sendJson(res, 200, { latest: null });
        const top = mp4s[0];
        const meta = await probeMedia(top.full).catch(() => ({ width: 1080, height: 1920, durationMs: 0 }));
        let matchedCopy = null;
        let matchedProjectName = null;
        let matchedProjectId = null;
        try {
          const allProjs = await listProjects();
          let ownerProj = null;
          for (const pr of allProjs) {
            const fp = await loadProject(pr.id).catch(() => null);
            if (!fp) continue;
            if (fp.lastExport?.path === top.full || fp.lastExport?.filename === top.name) {
              ownerProj = fp;
              break;
            }
          }
          if (!ownerProj) {
            const byPrefix = allProjs.find((pr) => {
              const safePrefix = String(pr.name || '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
              return safePrefix && top.name.startsWith(`${safePrefix}_`);
            });
            if (byPrefix) ownerProj = await loadProject(byPrefix.id).catch(() => null);
          }
          if (ownerProj) {
            matchedProjectId = ownerProj.id;
            matchedProjectName = ownerProj.name;
            matchedCopy = ownerProj.aiDirector?.postCopy || null;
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
        return sendJson(res, 200, await listLiveGeminiModels());
      }

      // ---- Camera / SD Card Scan, Eject & Import ----
      if ((pathname === '/api/dji/scan' || pathname === '/api/camera/scan') && req.method === 'GET') {
        return sendJson(res, 200, await scanDjiVolumes());
      }
      if ((pathname === '/api/dji/eject' || pathname === '/api/camera/eject') && req.method === 'POST') {
        const body = await readJsonBody(req);
        const scan = await scanDjiVolumes({ probeClips: false });
        const targetPaths = body.volumePath ? [String(body.volumePath)] : scan.volumes.map((v) => v.path);
        const allowed = new Set(scan.volumes.map((v) => v.path));
        const validTargets = targetPaths.filter((p) => allowed.has(p) && isPathInside(paths.volumesDir, p));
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
        const srcExt = path.extname(srcPath).toLowerCase();
        if (
          !ALLOWED_VIDEO_EXTS.has(srcExt) ||
          !isPathInside(paths.volumesDir, srcPath) ||
          !fs.existsSync(srcPath) ||
          !fs.statSync(srcPath).isFile()
        ) {
          return sendJson(res, 400, { error: 'Invalid or disconnected camera/SD card video file path.' });
        }
        const showCaptions = typeof body.showCaptions === 'boolean' ? body.showCaptions : undefined;
        return sendJson(res, 200, { job: startCameraImportJob(srcPath, { showCaptions }) });
      }

      // ---- Local File Uploads ----
      if (pathname === '/api/upload/video' && req.method === 'POST') {
        const origName = safeDecodeUriComponent(req.headers['x-filename'] || 'clip.mp4') || 'clip.mp4';
        const rawExt = path.extname(origName).toLowerCase();
        if (!ALLOWED_VIDEO_EXTS.has(rawExt)) {
          return sendJson(res, 400, { error: `Unsupported video format: ${rawExt || 'unknown'}. Use MP4, MOV, M4V, or WebM.` });
        }
        const stem = path.basename(origName, path.extname(origName)).replace(/[^a-zA-Z0-9_-]+/g, '_');
        const stamp = Date.now().toString(36);
        let destPath = path.join(paths.inboxDir, `${stem}_${stamp}${rawExt}`);
        let remuxPath = null;
        try {
          await readRawBodyToFile(req, destPath);
          const audioCodec = await probeAudioCodec(destPath);
          if (audioCodec.startsWith('pcm_')) {
            const meta = await probeMedia(destPath).catch(() => ({ durationMs: 0 }));
            remuxPath = path.join(paths.inboxDir, `${stem}_${stamp}_aac.mp4`);
            await remuxCameraClipWithProgress(destPath, remuxPath, meta.durationMs || 0);
            await fsp.rm(destPath, { force: true }).catch(() => {});
            destPath = remuxPath;
            remuxPath = null;
          }
          const rawShowCap = req.headers['x-show-captions'];
          const showCaptions = rawShowCap === 'true' ? true : rawShowCap === 'false' ? false : undefined;
          const project = await createProjectFromVideoFile(destPath, origName, 'local', { showCaptions });
          return sendJson(res, 200, { project });
        } catch (err) {
          await fsp.rm(destPath, { force: true }).catch(() => {});
          if (remuxPath) await fsp.rm(remuxPath, { force: true }).catch(() => {});
          throw err;
        }
      }
      if (pathname === '/api/upload/overlay' && req.method === 'POST') {
        const origName = safeDecodeUriComponent(req.headers['x-filename'] || 'overlay.png') || 'overlay.png';
        const rawExt = path.extname(origName).toLowerCase() || '.png';
        if (!ALLOWED_OVERLAY_EXTS.has(rawExt)) {
          return sendJson(res, 400, { error: `Unsupported overlay format: ${rawExt}` });
        }
        const stem = path.basename(origName, path.extname(origName)).replace(/[^a-zA-Z0-9_-]+/g, '_');
        const destName = `${stem}_${Date.now().toString(36)}${rawExt}`;
        const destPath = path.join(paths.overlaysDir, destName);
        try {
          await readRawBodyToFile(req, destPath);
          const isVideo = ALLOWED_VIDEO_EXTS.has(rawExt);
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
        } catch (err) {
          await fsp.rm(destPath, { force: true }).catch(() => {});
          throw err;
        }
      }

      // ---- Projects & Jobs ----
      if (pathname === '/api/projects' && req.method === 'GET') {
        return sendJson(res, 200, { projects: await listProjects() });
      }
      const projMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
      if (projMatch) {
        const projectId = validateProjectId(projMatch[1]);
        if (req.method === 'GET') return sendJson(res, 200, { project: await loadProject(projectId) });
        if (req.method === 'PUT') {
          const patch = sanitizeProjectPatch(await readJsonBody(req, 10 * 1024 * 1024));
          const existing = await loadProject(projectId);
          const merged = { ...existing, ...patch, id: existing.id };
          await saveProject(merged);
          return sendJson(res, 200, { project: merged });
        }
        if (req.method === 'DELETE') {
          const targetDir = path.join(paths.projectsDir, projectId);
          if (!isPathInside(paths.projectsDir, targetDir)) {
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
        const job = startTranscriptionJob(project, body.model || 'large-v3', {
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
          ? await runGeminiDirector(project, body.model || '', saveAiDirectorAtomic)
          : await runHeadlessCliDirector(project, provider, {
              effort: body.effort || 'low',
              opencodeModel: body.opencodeModel || '',
              customCliCmd: body.customCliCmd || '',
            }, saveAiDirectorAtomic);
        return sendJson(res, 200, { aiDirector: director });
      }

      const expMatch = /^\/api\/projects\/([^/]+)\/export$/.exec(pathname);
      if (expMatch && req.method === 'POST') {
        const projectId = validateProjectId(expMatch[1]);
        const payload = await readJsonBody(req, 250 * 1024 * 1024);
        const project = await loadProject(projectId);
        return sendJson(res, 200, { job: await startExportJob(project, payload) });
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
        const allowedRoots = [STUDIO_ROOT, paths.dataDir, paths.exportsDir, paths.inboxDir, paths.projectsDir, paths.overlaysDir];
        if (allowedRoots.some((r) => isPathInside(r, target)) && fs.existsSync(target)) {
          if (process.platform === 'darwin') await execFileAsync('open', ['-R', target]);
          else await execFileAsync('xdg-open', [path.dirname(target)]);
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 400, { error: 'Invalid path' });
      }

      // ---- Media & Thumbnail Streaming ----
      if (pathname.startsWith('/media/inbox/')) {
        const decoded = safeDecodeUriComponent(pathname.slice('/media/inbox/'.length));
        if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
        return streamFileWithRange(req, res, path.join(paths.inboxDir, path.basename(decoded)));
      }
      if (pathname.startsWith('/media/overlays/')) {
        const decoded = safeDecodeUriComponent(pathname.slice('/media/overlays/'.length));
        if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
        return streamFileWithRange(req, res, path.join(paths.overlaysDir, path.basename(decoded)));
      }
      if (pathname.startsWith('/media/exports/')) {
        const decoded = safeDecodeUriComponent(pathname.slice('/media/exports/'.length));
        if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
        return streamFileWithRange(req, res, path.join(paths.exportsDir, path.basename(decoded)));
      }
      if (pathname.startsWith('/thumbs/')) {
        const decoded = safeDecodeUriComponent(pathname.slice('/thumbs/'.length));
        if (!decoded) return sendJson(res, 400, { error: 'Invalid path' });
        return streamFileWithRange(req, res, path.join(paths.thumbsDir, path.basename(decoded)));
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
  return server;
}

// Start server only when executed directly (allows importing createAppServer in tests)
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const server = createAppServer(PORT);
  server.listen(PORT, HOST, () => {
    console.log(`CutRig running at http://${HOST}:${PORT}`);
    console.log(`Workspace: ${STUDIO_ROOT}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
