import test from 'node:test';
import assert from 'node:assert/strict';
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
import { ALLOWED_COLAB_GPUS, getColabInfo } from '../workers/colab-worker.mjs';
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
  splitCommandArgs,
} from '../lib/ai-director.mjs';
import { buildPostizSettings, fitYoutubeTags } from '../lib/postiz.mjs';
import { createAppServer } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// ---- Security & Path Validation Tests ----

test('isPathInside prevents sibling-prefix and .. directory traversal', () => {
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports/out.mp4'), true);
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports'), true);
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports-other/out.mp4'), false);
  assert.equal(isPathInside('/tmp/exports', '/tmp/exports/../secrets.json'), false);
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
    'from exporter import compute_output_dimensions, choose_target_bitrate_mbps, coalesce_ranges',
    `cases = ${JSON.stringify(cases)}`,
    'dims = [list(compute_output_dimensions(w, h, a)) for w, h, a in cases]',
    'br_4k = list(choose_target_bitrate_mbps(3840, 2160, 60_000_000))',
    'merged = coalesce_ranges([{"startMs": 0, "endMs": 1000}, {"startMs": 1010, "endMs": 2000}])',
    'print(json.dumps({"dims": dims, "br_4k": br_4k, "merged": merged}))',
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

  drawCaptionFrame(fakeCtx, 1920, 1080, cues, 500, { showCaptions: true, showOpeningHook: false }, false);
  assert.ok(draws > 0, 'Should draw captions when showCaptions is true');
});

test('Colab worker exports supported GPUs and non-blocking status probe', () => {
  assert.ok(ALLOWED_COLAB_GPUS.has('T4'));
  assert.ok(ALLOWED_COLAB_GPUS.has('L4'));
  const info = getColabInfo();
  assert.equal(typeof info.installed, 'boolean');
  assert.ok(['oauth2', 'adc'].includes(info.authMode));
});

test('AI Director helpers parse fenced JSON, split CLI args, and normalize beats', () => {
  const parsed = extractJsonObject('```json\n{"openingHook":"Test Hook","brollSuggestions":[{"timeMs":5000,"visualIdea":"Subtle punch-in on key stat"}]}\n```');
  assert.equal(parsed.openingHook, 'Test Hook');
  assert.deepEqual(splitCommandArgs('claude -p --model "sonnet 4"'), ['claude', '-p', '--model', 'sonnet 4']);
  const norm = normalizeDirectorResult(parsed, { provider: 'claude' });
  assert.equal(norm.openingHooks.length, 1);
  assert.equal(norm.brollSuggestions[0].actionType, 'punch_in');
  assert.equal(norm.brollSuggestions[0].endMs, 8000);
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
});

test('server.mjs exports createAppServer cleanly without binding on import', () => {
  assert.equal(typeof createAppServer, 'function');
});
