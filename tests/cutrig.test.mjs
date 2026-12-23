import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  coalesceSegments,
  computeOutputDimensions,
  cutRange,
  editedToSourceMs,
  formatResolutionTier,
  formatSrt,
  getActiveZoomMultiplier,
  groupWordsIntoCues,
  remapCuesToRanges,
  remapZoomBeatsToRanges,
  resolveKeptRanges,
  sourceToEditedMs,
  splitSegmentsAt,
} from '../public/timeline.js';
import { drawCaptionFrame } from '../public/caption-renderer.js';
import { extractHashtagsFromText } from '../public/postiz-ui.js';
import { ALLOWED_COLAB_GPUS, getColabInfo } from '../workers/colab-worker.mjs';
import { refreshStudioPaths } from '../lib/paths.mjs';
import {
  HttpError,
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  isPathInside,
  isSafeHttpUrl,
  safeDecodeUriComponent,
  sanitizeProjectPatch,
  validateProjectId,
  validateWhisperModel,
} from '../lib/security.mjs';
import {
  extractJsonObject,
  normalizeDirectorResult,
  spawnWithStdin,
  splitCommandArgs,
} from '../lib/ai-director.mjs';
import { buildPostizSettings, fitYoutubeTags } from '../lib/postiz.mjs';
import { createAppServer } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// ---- Security & Path Validation Tests ----

test('isPathInside prevents sibling-prefix, .. directory traversal, and symlink escape', async () => {
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports/out.mp4'), true);
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports'), true);
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports-other/out.mp4'), false);
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports/../secrets.json'), false);

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'cutrig_sym_'));
  try {
    const allowedDir = path.join(tmp, 'volumes');
    const outsideDir = path.join(tmp, 'outside');
    await fsp.mkdir(allowedDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.mp4');
    await fsp.writeFile(outsideFile, 'secret');
    const symlinkDir = path.join(allowedDir, 'Macintosh HD');
    await fsp.symlink(outsideDir, symlinkDir);

    assert.equal(isPathInside(allowedDir, symlinkDir), false);
    assert.equal(isPathInside(allowedDir, path.join(symlinkDir, 'secret.mp4')), false);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('validateProjectId rejects encoded traversal and accepts valid IDs', () => {
  assert.equal(validateProjectId('proj_abc123_def'), 'proj_abc123_def');
  assert.throws(() => validateProjectId('..%2F..%2Fetc'), HttpError);
  assert.throws(() => validateProjectId('../bad'), HttpError);
  assert.throws(() => validateProjectId('%E0%A4%A'), HttpError);
  assert.equal(safeDecodeUriComponent('%E0%A4%A'), null);
});

test('Host and Origin guards block DNS rebinding and cross-site CSRF', () => {
  assert.equal(isAllowedLocalHost('127.0.0.1:4173', 4173), true);
  assert.equal(isAllowedLocalHost('localhost:4173', 4173), true);
  assert.equal(isAllowedLocalHost('evil.example:4173', 4173), false);

  assert.equal(isAllowedLocalOrigin('http://127.0.0.1:4173', 'same-origin', 4173), true);
  assert.equal(isAllowedLocalOrigin(undefined, undefined, 4173), true);
  assert.equal(isAllowedLocalOrigin('https://attacker.example', 'cross-site', 4173), false);
  assert.equal(isAllowedLocalOrigin('http://127.0.0.1:9999', 'same-site', 4173), false);
});

test('sanitizeProjectPatch strips immutable server fields and invalid LUTs', () => {
  const clean = sanitizeProjectPatch({
    name: 'My Edit',
    videoPath: '/etc/passwd',
    id: 'hijack',
    cutConfig: { aspectPreset: '16:9', lutPath: '/etc/passwd' },
  });
  assert.equal(clean.name, 'My Edit');
  assert.equal('videoPath' in clean, false);
  assert.equal('id' in clean, false);
  assert.equal(clean.cutConfig.lutPath, '');
  assert.equal(isSafeHttpUrl('https://postiz.example.com'), true);
  assert.equal(isSafeHttpUrl('file:///etc/passwd'), false);
});

test('validateWhisperModel enforces model allowlist', () => {
  assert.equal(validateWhisperModel('large-v3-turbo'), 'large-v3-turbo');
  assert.throws(() => validateWhisperModel('--evil-flag'), HttpError);
});

// ---- Timeline & Remapping Tests ----

test('coalesceSegments, cutRange, splitSegmentsAt, and gapless mapping work cleanly', () => {
  const base = [{ id: 's0', startMs: 0, endMs: 20000, isDeleted: false }];
  const afterCut = cutRange(base, 5000, 10000);
  const kept = resolveKeptRanges(20000, { trimStartMs: 0, trimEndMs: 20000, autoCutSilences: false }, [], afterCut);
  assert.deepEqual(kept, [
    { startMs: 0, endMs: 5000 },
    { startMs: 10000, endMs: 20000 },
  ]);
  assert.equal(editedToSourceMs(6000, kept), 11000);
  assert.equal(sourceToEditedMs(11000, kept), 6000);

  const restored = coalesceSegments(afterCut.map((s) => ({ ...s, isDeleted: false })));
  assert.equal(restored.length, 1);
  assert.equal(restored[0].startMs, 0);
  assert.equal(restored[0].endMs, 20000);

  const split = splitSegmentsAt(base, 8000);
  assert.equal(split.length, 2);
});

test('zoom beats and cues remap accurately across cuts and export clean SRT', () => {
  const kept = [
    { startMs: 0, endMs: 4000 },
    { startMs: 8000, endMs: 12000 },
  ];
  const words = [
    { id: 'w0', text: 'Hello', startMs: 500, endMs: 1000 },
    { id: 'w1', text: 'world.', startMs: 1050, endMs: 1600 },
    { id: 'w2', text: 'Cut', startMs: 5000, endMs: 5500 },
    { id: 'w3', text: 'Next.', startMs: 9000, endMs: 9500 },
  ];
  const cues = groupWordsIntoCues(words, 4);
  const remapped = remapCuesToRanges(cues, kept);
  assert.equal(remapped.length, 2);
  assert.equal(remapped[1].words[0].startMs, 5000);

  const srt = formatSrt(remapped);
  assert.match(srt, /00:00:00,500 --> 00:00:01,600/);
  assert.match(srt, /Next\./);

  const beats = remapZoomBeatsToRanges(
    [{ id: 'zb1', startMs: 8500, endMs: 11500, scale: 1.12, mode: 'punch' }],
    kept,
  );
  assert.equal(beats.length, 1);
  assert.equal(beats[0].startMs, 4500);
  assert.equal(getActiveZoomMultiplier(beats, 5000), 1.12);
});

// ---- Resolution Parity & Caption Toggle Tests ----

test('computeOutputDimensions preserves native 4K, 3K, 1080p for 16:9 and 9:16', () => {
  assert.deepEqual(computeOutputDimensions(3840, 2160, '16:9'), { width: 3840, height: 2160 });
  assert.deepEqual(computeOutputDimensions(2160, 3840, '9:16'), { width: 2160, height: 3840 });
  assert.deepEqual(computeOutputDimensions(1728, 3072, '9:16'), { width: 1728, height: 3072 });
  assert.deepEqual(computeOutputDimensions(1080, 1920, '9:16'), { width: 1080, height: 1920 });
  assert.deepEqual(computeOutputDimensions(3840, 2160, 'original'), { width: 3840, height: 2160 });
  assert.equal(formatResolutionTier(3840, 2160), '4K');
  assert.equal(formatResolutionTier(1728, 3072), '3K');
  assert.equal(formatResolutionTier(1080, 1920), '1080p');
});

test('Python exporter.py compute_output_dimensions and bitrates match JS timeline.js', () => {
  const cases = [
    [3840, 2160, '16:9'],
    [3840, 2160, '9:16'],
    [2160, 3840, '9:16'],
    [1728, 3072, '9:16'],
    [1080, 1920, '9:16'],
    [3840, 2160, 'original'],
  ];
  const pyCode = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(REPO_ROOT)})`,
    'from exporter import compute_output_dimensions, choose_target_bitrate_mbps, coalesce_ranges, compute_crop_geometry',
    `cases = ${JSON.stringify(cases)}`,
    'dims = [list(compute_output_dimensions(w, h, a)) for w, h, a in cases]',
    'br_4k = list(choose_target_bitrate_mbps(3840, 2160, 60_000_000))',
    'merged = coalesce_ranges([{"startMs": 0, "endMs": 1000}, {"startMs": 1010, "endMs": 2000}])',
    'crop_cross = compute_crop_geometry(3840, 2160, 1216, 2160, 1.0, 0.0, 0.0)',
    'print(json.dumps({"dims": dims, "br_4k": br_4k, "merged": merged, "crop_cross": crop_cross}))',
  ].join('\n');
  const pyOut = JSON.parse(execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' }));
  for (let i = 0; i < cases.length; i++) {
    const [w, h, a] = cases[i];
    const js = computeOutputDimensions(w, h, a);
    assert.deepEqual(pyOut.dims[i], [js.width, js.height], `Mismatch for ${w}x${h} ${a}`);
  }
  assert.ok(pyOut.br_4k[0] >= 45 && pyOut.br_4k[0] <= 80);
  assert.equal(pyOut.merged.length, 1);
  assert.equal(pyOut.merged[0].endMs, 2000);
  // 16:9 (3840x2160) -> 9:16 (1216x2160) must center-crop at x = (3840 - 1216) / 2 = 1312, never 0
  assert.equal(pyOut.crop_cross.actualW, 3840);
  assert.equal(pyOut.crop_cross.actualH, 2160);
  assert.equal(pyOut.crop_cross.cropX, 1312);
  assert.equal(pyOut.crop_cross.cropY, 0);
});

test('drawCaptionFrame honors showCaptions toggle without affecting hooks', () => {
  let draws = 0;
  const fakeCtx = {
    clearRect() {},
    save() {},
    restore() {},
    fillRect() { draws++; },
    fillText() { draws++; },
    strokeText() { draws++; },
    measureText() { return { width: 50 }; },
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    roundRect() {},
    fill() {},
    stroke() {},
    font: '',
    textAlign: '',
    textBaseline: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
    lineJoin: '',
  };
  const cues = [{ id: 'c1', words: [{ id: 'w1', text: 'hello', startMs: 0, endMs: 1000 }] }];

  drawCaptionFrame(fakeCtx, 1920, 1080, cues, 500, { showCaptions: false, showOpeningHook: false }, false);
  assert.equal(draws, 0, 'Should draw nothing when showCaptions is false');

  const fontsSeen = [];
  const origSave = fakeCtx.save;
  fakeCtx.save = () => { origSave(); };
  drawCaptionFrame(fakeCtx, 3840, 2160, cues, 500, { showCaptions: true, showOpeningHook: false }, false);
  fontsSeen.push(fakeCtx.font);
  assert.ok(draws > 0, 'Should draw captions when showCaptions is true');

  const font16x9 = fakeCtx.font;
  drawCaptionFrame(fakeCtx, 2160, 3840, cues, 500, { showCaptions: true, showOpeningHook: false }, false);
  const font9x16 = fakeCtx.font;
  assert.equal(font16x9, font9x16, '16:9 4K and 9:16 4K captions should scale proportionally from min(width, height)');
});

test('Colab worker exports supported GPUs and non-blocking status probe', () => {
  assert.ok(ALLOWED_COLAB_GPUS.has('T4'));
  assert.ok(ALLOWED_COLAB_GPUS.has('L4'));
  const info = getColabInfo();
  assert.equal(typeof info.installed, 'boolean');
  assert.ok(['oauth2', 'adc'].includes(info.authMode));
});

test('AI Director helpers parse fenced JSON, sanitize timestamps, and swallow early CLI EPIPE', async () => {
  const parsed = extractJsonObject(
    '```json\n{"openingHook":"Test Hook","suggestedCuts":[{"startMs":"100","endMs":"950","label":"Um"},{"startMs":"bad\\" onclick=\\"evil()","endMs":500},{"startMs":800,"endMs":400}],"brollSuggestions":[{"timeMs":5000,"visualIdea":"Subtle punch-in on key stat"}]}\n```',
  );
  assert.equal(parsed.openingHook, 'Test Hook');
  assert.deepEqual(splitCommandArgs('claude -p --model "sonnet 4"'), ['claude', '-p', '--model', 'sonnet 4']);
  const norm = normalizeDirectorResult(parsed, { provider: 'claude' });
  assert.equal(norm.openingHooks.length, 1);
  assert.equal(norm.suggestedCuts.length, 1);
  assert.equal(norm.suggestedCuts[0].startMs, 100);
  assert.equal(norm.suggestedCuts[0].endMs, 950);
  assert.equal(norm.brollSuggestions[0].actionType, 'punch_in');
  assert.equal(norm.brollSuggestions[0].endMs, 8000);

  // Writing >512 KB to a child process that exits immediately must never throw unhandled EPIPE
  const res = await spawnWithStdin(process.execPath, ['-e', 'process.exit(0)'], 'A'.repeat(512 * 1024));
  assert.equal(typeof res.stdout, 'string');
});

test('Postiz helpers enforce YouTube tag cap and platform defaults', () => {
  const manyTags = Array.from({ length: 80 }, (_, i) => `#tag_number_${i}_extra`);
  const fitted = fitYoutubeTags(manyTags);
  const totalLen = fitted.reduce((acc, t) => acc + t.label.length, 0);
  assert.ok(totalLen <= 490);

  const yt = buildPostizSettings('youtube', { title: 'My Video', tags: ['#ai', '#devops'] }, { youtubePrivacy: 'public' });
  assert.equal(yt.__type, 'youtube');
  assert.equal(yt.type, 'public');
  assert.equal(yt.made_with_ai, false);
  assert.equal(yt.selfDeclaredMadeForKids, 'no');

  const tt = buildPostizSettings('tiktok', { title: 'My Video' }, { tiktokMethod: 'UPLOAD' });
  assert.equal(tt.content_posting_method, 'UPLOAD');
  assert.equal(tt.privacy_level, 'SELF_ONLY');
  assert.deepEqual(extractHashtagsFromText('Ship fast #cutrig #macos #cutrig', ['#old']), ['#cutrig', '#macos']);
});

test('exporter.py renders cross-aspect 16:9 -> 9:16 center crop and clamped zoom beats via FFmpeg', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'cutrig_ff_'));
  try {
    const srcMp4 = path.join(tmp, 'src_16x9.mp4');
    const outMp4 = path.join(tmp, 'out_9x16.mp4');
    const specJson = path.join(tmp, 'spec.json');

    // Build 1.2s 640x360 (16:9) synthetic video: left=RED, center=GREEN, right=BLUE + 48kHz audio
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=212x360:d=1.2',
      '-f', 'lavfi', '-i', 'color=c=green:s=216x360:d=1.2',
      '-f', 'lavfi', '-i', 'color=c=blue:s=212x360:d=1.2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.2',
      '-filter_complex', '[0:v][1:v][2:v]hstack=inputs=3,format=yuv420p[v]',
      '-map', '[v]', '-map', '3:a',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac',
      srcMp4,
    ]);

    // Include 2 kept ranges (total 0.90s), 1 valid punch-in zoom beat, and 1 tail-clamped <0.1s zoom beat
    await fsp.writeFile(specJson, JSON.stringify({
      inputPath: srcMp4,
      outputPath: outMp4,
      cutConfig: { aspectPreset: '9:16', videoZoom: 1.0, videoPanX: 0.0, videoPanY: 0.0, colorMode: 'normal' },
      keptRanges: [
        { startMs: 0, endMs: 450 },
        { startMs: 650, endMs: 1100 },
      ],
      remappedZoomBeats: [
        { startMs: 100, endMs: 400, scale: 1.12, mode: 'punch' },
        { startMs: 860, endMs: 1150, scale: 1.15, mode: 'push' }, // clamps to 0.04s (<0.12s) against 0.90s total!
      ],
      remappedOverlays: [],
      captionFrames: [],
    }));

    execFileSync('python3', [path.join(REPO_ROOT, 'exporter.py'), '--spec', specJson], { stdio: 'pipe' });
    assert.equal(fs.existsSync(outMp4), true);

    // Sample center 1x1 RGB pixel of exported 9:16 video -> must be GREEN center strip, NOT RED left edge!
    const rgb = execFileSync('ffmpeg', [
      '-v', 'error', '-i', outMp4,
      '-vf', 'crop=2:2:(iw-2)/2:(ih-2)/2',
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ]);
    assert.ok(rgb.length >= 3);
    const [r, g, b] = [rgb[0], rgb[1], rgb[2]];
    assert.ok(g > 110 && g > r + 50 && g > b + 50, `Expected green center crop, got RGB(${r}, ${g}, ${b})`);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('Live HTTP server enforces security guards, range streaming, path validation, and Postiz isolation', async () => {
  const prevDataDir = process.env.CUTRIG_DATA_DIR;
  const prevVolDir = process.env.CUTRIG_VOLUMES_DIR;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'cutrig_http_'));
  const dataDir = path.join(tmp, 'data');
  const volumesDir = path.join(tmp, 'volumes');
  const outsideDir = path.join(tmp, 'outside');
  await fsp.mkdir(volumesDir, { recursive: true });
  await fsp.mkdir(outsideDir, { recursive: true });

  process.env.CUTRIG_DATA_DIR = dataDir;
  process.env.CUTRIG_VOLUMES_DIR = volumesDir;
  refreshStudioPaths();

  const server = createAppServer(0);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint
    const healthResp = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthResp.status, 200);
    const health = await healthResp.json();
    assert.equal(health.ok, true);

    // 2. Host header DNS-rebinding guard -> 403
    const badHostCode = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/health',
        method: 'GET',
        headers: { Host: `evil.example:${port}` },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostCode, 403);

    // 3. Cross-site Origin / Sec-Fetch-Site CSRF guard -> 403
    const csrfResp = await fetch(`${baseUrl}/api/settings/gemini-key`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://attacker.example',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ apiKey: 'test' }),
    });
    assert.equal(csrfResp.status, 403);

    // 4. Omitted Content-Type on non-empty mutation -> 415
    const noCtCode = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ apiKey: '' });
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/api/settings/gemini-key',
        method: 'POST',
        headers: { 'Content-Length': Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(noCtCode, 415);

    // 5. Non-video upload rejected with 400
    const badUpload = await fetch(`${baseUrl}/api/upload/video`, {
      method: 'POST',
      headers: { 'X-Filename': 'readme.txt' },
      body: 'not a video',
    });
    assert.equal(badUpload.status, 400);

    // 6. Symlink inside volumesDir pointing outside is blocked on /api/dji/import
    const secretVideo = path.join(outsideDir, 'outside.mp4');
    await fsp.writeFile(secretVideo, 'fake');
    await fsp.symlink(outsideDir, path.join(volumesDir, 'escape_vol'));
    const symImport = await fetch(`${baseUrl}/api/dji/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullPath: path.join(volumesDir, 'escape_vol', 'outside.mp4') }),
    });
    assert.equal(symImport.status, 400);

    // 7. Unwritable path in /api/settings/paths returns 400 instead of persisting bad config
    const blockingFile = path.join(tmp, 'not_a_dir');
    await fsp.writeFile(blockingFile, 'file');
    const badPaths = await fetch(`${baseUrl}/api/settings/paths`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exportsDir: path.join(blockingFile, 'exports') }),
    });
    assert.equal(badPaths.status, 400);

    // 8. Real synthetic MP4 upload + HEAD + HTTP 206 Range streaming + cross-project Postiz isolation
    const clipPath = path.join(tmp, 'sample.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=purple:s=320x240:d=0.5',
      '-c:v', 'libx264', '-preset', 'ultrafast',
      clipPath,
    ]);
    const clipBuf = await fsp.readFile(clipPath);

    const upA = await fetch(`${baseUrl}/api/upload/video`, {
      method: 'POST',
      headers: { 'X-Filename': 'Alpha_Clip.mp4' },
      body: clipBuf,
    });
    assert.equal(upA.status, 200);
    const { project: projA } = await upA.json();

    // Attach AI Director postCopy to Project A
    const putA = await fetch(`${baseUrl}/api/projects/${projA.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aiDirector: { postCopy: { title: 'Alpha Exclusive Title', description: 'Alpha body', hashtags: ['#alpha'] } },
      }),
    });
    assert.equal(putA.status, 200);

    // Test HEAD + HTTP 206 partial content on Project A's uploaded video
    const headResp = await fetch(`${baseUrl}${projA.videoUrl}`, { method: 'HEAD' });
    assert.equal(headResp.status, 200);
    const rangeResp = await fetch(`${baseUrl}${projA.videoUrl}`, {
      headers: { Range: 'bytes=0-31' },
    });
    assert.equal(rangeResp.status, 206);
    const chunk = Buffer.from(await rangeResp.arrayBuffer());
    assert.equal(chunk.length, 32);

    // Upload Project B (no AI Director) and write an export owned by Project B
    const upB = await fetch(`${baseUrl}/api/upload/video`, {
      method: 'POST',
      headers: { 'X-Filename': 'Beta_Clip.mp4' },
      body: clipBuf,
    });
    assert.equal(upB.status, 200);
    const { project: projB } = await upB.json();
    const betaExport = path.join(dataDir, 'exports', 'Beta_Clip_2026-12-22T22-00-00.mp4');
    await fsp.copyFile(clipPath, betaExport);

    // Latest export must match Beta_Clip and NOT borrow Alpha_Clip's postCopy
    const latestResp = await fetch(`${baseUrl}/api/exports/latest`);
    assert.equal(latestResp.status, 200);
    const { latest } = await latestResp.json();
    assert.equal(latest.projectId, projB.id);
    assert.equal(latest.postCopy, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevDataDir === undefined) delete process.env.CUTRIG_DATA_DIR;
    else process.env.CUTRIG_DATA_DIR = prevDataDir;
    if (prevVolDir === undefined) delete process.env.CUTRIG_VOLUMES_DIR;
    else process.env.CUTRIG_VOLUMES_DIR = prevVolDir;
    refreshStudioPaths();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
