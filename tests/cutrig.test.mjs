import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  coalesceSegments,
  computeOutputDimensions,
  formatResolutionTier,
} from '../public/timeline.js';
import { drawCaptionFrame } from '../public/caption-renderer.js';
import { ALLOWED_COLAB_GPUS, getColabInfo } from '../workers/colab-worker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('coalesceSegments merges touching segments losslessly on cut undo', () => {
  const segs = [
    { id: 's0', startMs: 0, endMs: 5000, isDeleted: false },
    { id: 's1', startMs: 5000, endMs: 10000, isDeleted: false },
    { id: 's2', startMs: 10000, endMs: 15000, isDeleted: true },
    { id: 's3', startMs: 15000, endMs: 20000, isDeleted: false },
  ];
  const merged = coalesceSegments(segs);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].startMs, 0);
  assert.equal(merged[0].endMs, 10000);
  assert.equal(merged[1].isDeleted, true);
  assert.equal(merged[2].startMs, 15000);
  assert.equal(merged[2].endMs, 20000);
});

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

test('Python exporter.py compute_output_dimensions matches JS timeline.js', () => {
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
    'from exporter import compute_output_dimensions',
    `cases = ${JSON.stringify(cases)}`,
    'print(json.dumps([list(compute_output_dimensions(w, h, a)) for w, h, a in cases]))',
  ].join('\n');
  const pyOut = JSON.parse(execFileSync('python3', ['-c', pyCode], { encoding: 'utf8' }));
  for (let i = 0; i < cases.length; i++) {
    const [w, h, a] = cases[i];
    const js = computeOutputDimensions(w, h, a);
    assert.deepEqual(pyOut[i], [js.width, js.height], `Mismatch for ${w}x${h} ${a}`);
  }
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
