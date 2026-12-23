import {
  computeOutputDimensions,
  cutRange,
  editedToSourceMs,
  formatResolutionTier,
  formatSrt,
  formatTime,
  getActiveZoomMultiplier,
  groupWordsIntoCues,
  remapCuesToRanges,
  remapOverlaysToRanges,
  remapZoomBeatsToRanges,
  resolveKeptRanges,
  sourceToEditedMs,
  splitSegmentsAt,
  toggleSegmentDeleted,
} from './timeline.js';
import {
  CAPTION_PRESETS,
  drawCaptionFrame,
  renderExportCaptionPlates,
} from './caption-renderer.js';

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const appState = {
  project: null,
  projects: [],
  selectedOverlayId: null,
  activeTab: 'ai',
  cutSelStartMs: 0,
  cutSelEndMs: 0,
  cutBracketActive: true,
  isPlaying: false,
  editedPosMs: 0,
  sourcePosMs: 0,
  undoStack: [],
  redoStack: [],
  lastCoalesceKey: null,
  lastCoalesceAt: 0,
  saveTimer: null,
  overlayVideoEls: new Map(),
  lastExportPath: null,
  lastExportDims: null,
  postizDraftCopies: {},
  activePostizCopyKey: 'youtube',
  postiz: {
    configured: false,
    baseUrl: '',
    lanUrl: '',
    channels: [],
  },
};

// ---- Toast & Persistence Helpers ----

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

function scheduleProjectSave() {
  if (!appState.project) return;
  clearTimeout(appState.saveTimer);
  appState.saveTimer = setTimeout(async () => {
    const p = appState.project;
    if (!p) return;
    await fetch(`/api/projects/${encodeURIComponent(p.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawWords: p.rawWords,
        cues: p.cues,
        speechRanges: p.speechRanges,
        timelineSegments: p.timelineSegments,
        overlays: p.overlays,
        zoomBeats: p.zoomBeats || [],
        style: p.style,
        cutConfig: p.cutConfig,
        aiDirector: p.aiDirector,
      }),
    }).catch(() => {});
  }, 450);
}

// ---- Complete Coalesced Undo / Redo ----

function snapshotProject(p) {
  return JSON.stringify({
    timelineSegments: p.timelineSegments,
    cutConfig: p.cutConfig,
    style: p.style,
    cues: p.cues,
    overlays: p.overlays,
    zoomBeats: p.zoomBeats || [],
    aiDirector: p.aiDirector || null,
    selectedOverlayId: appState.selectedOverlayId,
  });
}

function pushUndo(coalesceKey = null) {
  const p = appState.project;
  if (!p) return;
  const now = Date.now();
  if (coalesceKey && coalesceKey === appState.lastCoalesceKey && (now - appState.lastCoalesceAt) < 900) {
    appState.lastCoalesceAt = now;
    return;
  }
  appState.lastCoalesceKey = coalesceKey;
  appState.lastCoalesceAt = now;

  const snap = snapshotProject(p);
  if (appState.undoStack[appState.undoStack.length - 1] === snap) return;
  appState.undoStack.push(snap);
  if (appState.undoStack.length > 50) appState.undoStack.shift();
  appState.redoStack = [];
  updateUndoButtons();
}

function performUndo() {
  if (!appState.project || !appState.undoStack.length) return;
  appState.lastCoalesceKey = null;
  appState.redoStack.push(snapshotProject(appState.project));
  const prev = JSON.parse(appState.undoStack.pop());
  Object.assign(appState.project, {
    timelineSegments: prev.timelineSegments,
    cutConfig: prev.cutConfig,
    style: prev.style,
    cues: prev.cues,
    overlays: prev.overlays,
    zoomBeats: prev.zoomBeats || [],
    aiDirector: prev.aiDirector ?? appState.project.aiDirector,
  });
  appState.selectedOverlayId = prev.selectedOverlayId;
  scheduleProjectSave();
  refreshAllUi();
  showToast('Undid last change');
}

function performRedo() {
  if (!appState.project || !appState.redoStack.length) return;
  appState.lastCoalesceKey = null;
  appState.undoStack.push(snapshotProject(appState.project));
  const next = JSON.parse(appState.redoStack.pop());
  Object.assign(appState.project, {
    timelineSegments: next.timelineSegments,
    cutConfig: next.cutConfig,
    style: next.style,
    cues: next.cues,
    overlays: next.overlays,
    zoomBeats: next.zoomBeats || [],
    aiDirector: next.aiDirector ?? appState.project.aiDirector,
  });
  appState.selectedOverlayId = next.selectedOverlayId;
  scheduleProjectSave();
  refreshAllUi();
  showToast('Redid change');
}

function updateUndoButtons() {
  const uCount = appState.undoStack.length;
  const rCount = appState.redoStack.length;
  const btnU = $('btnUndo');
  const btnR = $('btnRedo');
  btnU.disabled = uCount === 0;
  btnR.disabled = rCount === 0;
  btnU.textContent = uCount > 0 ? `↩ Undo (${uCount})` : '↩ Undo';
  btnR.textContent = rCount > 0 ? `↪ Redo (${rCount})` : '↪ Redo';
  btnU.classList.toggle('has-history', uCount > 0);
  btnR.classList.toggle('has-history', rCount > 0);
}

// ---- Computed Connected Timeline Helpers ----

function getKeptRanges() {
  const p = appState.project;
  if (!p) return [];
  return resolveKeptRanges(p.metadata.durationMs, p.cutConfig, p.speechRanges, p.timelineSegments);
}

function getOutputDurationMs() {
  return getKeptRanges().reduce((s, r) => s + Math.max(0, r.endMs - r.startMs), 0);
}

function getRemappedCues() {
  const p = appState.project;
  if (!p) return [];
  const kept = getKeptRanges();
  return kept.length ? remapCuesToRanges(p.cues, kept) : p.cues;
}

function getRemappedOverlays() {
  const p = appState.project;
  if (!p) return [];
  const kept = getKeptRanges();
  return kept.length ? remapOverlaysToRanges(p.overlays, kept) : p.overlays;
}

function getRemappedZoomBeats() {
  const p = appState.project;
  if (!p || !p.zoomBeats?.length) return [];
  const kept = getKeptRanges();
  return kept.length ? remapZoomBeatsToRanges(p.zoomBeats, kept) : p.zoomBeats;
}

// ---- Playback Engine (Seamless Connected Cuts) ----

const mainVideo = $('mainVideo');

function seekToSourceMs(targetSourceMs) {
  const p = appState.project;
  if (!p) return;
  const kept = getKeptRanges();
  let clamped = Math.max(0, Math.min(p.metadata.durationMs, targetSourceMs));
  if (kept.length) {
    const inside = kept.find((r) => clamped >= r.startMs && clamped <= r.endMs);
    if (!inside) {
      const next = kept.find((r) => r.startMs >= clamped) || kept[0];
      clamped = next.startMs;
    }
  }
  mainVideo.currentTime = clamped / 1000;
  appState.sourcePosMs = clamped;
  appState.editedPosMs = sourceToEditedMs(clamped, kept);
  drawPlayheadAndCanvas();
}

function seekToEditedMs(targetEditedMs) {
  const kept = getKeptRanges();
  const srcMs = editedToSourceMs(targetEditedMs, kept);
  seekToSourceMs(srcMs);
}

function togglePlay() {
  if (!appState.project) return;
  if (mainVideo.paused) {
    const kept = getKeptRanges();
    const curMs = mainVideo.currentTime * 1000;
    if (kept.length) {
      const inKept = kept.some((r) => curMs >= r.startMs && curMs < r.endMs - 40);
      if (!inKept) {
        const next = kept.find((r) => r.startMs >= curMs) || kept[0];
        mainVideo.currentTime = next.startMs / 1000;
      }
    }
    mainVideo.play().catch(() => {});
  } else {
    mainVideo.pause();
  }
}

mainVideo.addEventListener('play', () => {
  appState.isPlaying = true;
  $('btnPlay').textContent = '⏸';
});
mainVideo.addEventListener('pause', () => {
  appState.isPlaying = false;
  $('btnPlay').textContent = '▶';
});

function animationTick() {
  const p = appState.project;
  if (p) {
    const kept = getKeptRanges();
    let curMs = mainVideo.currentTime * 1000;

    // Seamless skip across cut-out gaps during playback
    if (!mainVideo.paused && kept.length) {
      const activeIdx = kept.findIndex((r) => curMs >= r.startMs - 20 && curMs < r.endMs - 25);
      if (activeIdx === -1) {
        const next = kept.find((r) => r.startMs > curMs) || kept[0];
        mainVideo.currentTime = next.startMs / 1000;
        curMs = next.startMs;
      }
    }

    appState.sourcePosMs = curMs;
    appState.editedPosMs = sourceToEditedMs(curMs, kept);
    updateLiveVideoTransform();
    drawPlayheadAndCanvas();
    syncLiveOverlays();
  }
  requestAnimationFrame(animationTick);
}
requestAnimationFrame(animationTick);

// ---- Live Preview Canvas + Overlays ----

function updateLiveVideoTransform() {
  const p = appState.project;
  if (!p) return;
  const baseZ = p.cutConfig.videoZoom || 1.0;
  const beatMult = getActiveZoomMultiplier(getRemappedZoomBeats(), appState.editedPosMs);
  const effZ = Number((baseZ * beatMult).toFixed(4));
  const px = (p.cutConfig.videoPanX || 0) * 100;
  const py = (p.cutConfig.videoPanY || 0) * 100;
  const nextTransform = `translate(${px}%, ${py}%) scale(${effZ})`;
  if (appState._lastTransform !== nextTransform) {
    appState._lastTransform = nextTransform;
    mainVideo.style.transform = nextTransform;
  }
}

function fitPreviewFrameToViewport() {
  const p = appState.project;
  const frame = $('previewFrame');
  if (!p || !frame || !frame.parentElement) return;
  const aspect = p.cutConfig.aspectPreset || (p.metadata.width > p.metadata.height ? '16:9' : '9:16');
  const outDims = computeOutputDimensions(p.metadata.width, p.metadata.height, aspect);
  const ratio = outDims.width / Math.max(1, outDims.height);
  const wrap = frame.parentElement;
  const wrapW = Math.max(200, wrap.clientWidth);
  const wrapH = Math.max(180, wrap.clientHeight);
  if (wrapW / wrapH > ratio) {
    frame.style.height = `${wrapH}px`;
    frame.style.width = `${Math.round(wrapH * ratio)}px`;
  } else {
    frame.style.width = `${wrapW}px`;
    frame.style.height = `${Math.round(wrapW / ratio)}px`;
  }
}

function applyPreviewTransformAndColor() {
  const p = appState.project;
  if (!p) return;
  const frame = $('previewFrame');
  const aspect = p.cutConfig.aspectPreset || (p.metadata.width > p.metadata.height ? '16:9' : '9:16');
  frame.className = `preview-frame aspect-${aspect.replace(':', '-')}`;
  fitPreviewFrameToViewport();
  requestAnimationFrame(() => fitPreviewFrameToViewport());

  appState._lastTransform = null;
  updateLiveVideoTransform();

  const colorMode = p.cutConfig.colorMode || 'normal';
  if (colorMode === 'dlogm') {
    mainVideo.style.filter = 'contrast(1.18) saturate(1.24) brightness(1.03)';
  } else if (colorMode === 'vivid') {
    mainVideo.style.filter = 'contrast(1.08) saturate(1.14)';
  } else {
    mainVideo.style.filter = 'none';
  }
}

function drawPlayheadAndCanvas() {
  const p = appState.project;
  if (!p) return;
  const dur = Math.max(1, p.metadata.durationMs);
  const outDur = getOutputDurationMs();
  const kept = getKeptRanges();
  const removedMs = Math.max(0, dur - outDur);

  $('timeReadout').textContent = `${formatTime(appState.editedPosMs)} / ${formatTime(outDur || dur)}`;
  const jb = $('joinedBadge');
  if (removedMs >= 200) {
    jb.textContent = `${kept.length} clips joined (-${(removedMs / 1000).toFixed(1)}s)`;
    jb.classList.remove('hidden');
  } else {
    jb.classList.add('hidden');
  }

  // Move Playhead Needle
  const trackEl = $('videoTrack');
  const trackW = trackEl.clientWidth || 1;
  const frac = Math.max(0, Math.min(1, appState.sourcePosMs / dur));
  $('playheadNeedle').style.left = `${frac * trackW}px`;

  // Render live captions onto Canvas
  const canvas = $('captionCanvas');
  const rect = $('previewFrame').getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = Math.max(2, Math.round(rect.width * dpr));
  const ch = Math.max(2, Math.round(rect.height * dpr));
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext('2d');
  drawCaptionFrame(ctx, cw, ch, getRemappedCues(), appState.editedPosMs, p.style, p.style.showSafeZones);

  // Highlight active cue card in Captions tab
  const activeTime = appState.editedPosMs;
  document.querySelectorAll('.cue-card').forEach((card) => {
    const s = Number(card.dataset.start);
    const e = Number(card.dataset.end);
    card.classList.toggle('active', activeTime >= s && activeTime <= e);
  });
}

function syncLiveOverlays() {
  const p = appState.project;
  if (!p) return;
  const host = $('videoOverlaysLayer');
  const frameRect = $('previewFrame').getBoundingClientRect();
  if (!frameRect.width || !frameRect.height) return;

  const remapped = getRemappedOverlays();
  const active = remapped.filter((ov) => appState.editedPosMs >= ov.startMs && appState.editedPosMs <= ov.endMs);
  const activeIds = new Set(active.map((o) => o.id));

  // Remove inactive DOM nodes
  for (const child of [...host.children]) {
    if (!activeIds.has(child.dataset.ovId)) {
      const vid = child.querySelector('video');
      if (vid) vid.pause();
      child.remove();
    }
  }

  for (const ov of active) {
    let box = host.querySelector(`[data-ov-id="${ov.id}"]`);
    if (!box) {
      box = document.createElement('div');
      box.className = 'ov-live-box';
      box.dataset.ovId = ov.id;
      box.dataset.baseId = ov.baseId || ov.id;
      if (ov.mediaType === 'video') {
        const v = document.createElement('video');
        v.src = ov.url;
        v.muted = true;
        v.loop = true;
        v.playsInline = true;
        v.preload = 'auto';
        box.appendChild(v);
      } else {
        const img = document.createElement('img');
        img.src = ov.url;
        box.appendChild(img);
      }
      // Allow dragging overlay directly on preview!
      box.addEventListener('pointerdown', (ev) => startPreviewOverlayDrag(ev, ov.baseId || ov.id));
      host.appendChild(box);
    }

    const srcAspect = (ov.width || 1080) / Math.max(1, ov.height || 1080);
    const cropMap = { original: srcAspect, '1:1': 1, '16:9': 16 / 9, '9:16': 9 / 16 };
    const targetAspect = cropMap[ov.cropMode || 'original'] || srcAspect;

    let dw = frameRect.width * (ov.widthFraction || 0.52);
    let dh = Math.min(dw / targetAspect, frameRect.height * 0.92);
    dw = dh * targetAspect;

    const left = frameRect.width * (ov.centerX ?? 0.5) - dw / 2;
    const top = frameRect.height * (ov.centerY ?? 0.28) - dh / 2;
    const rad = Math.min(dw, dh) * (ov.cornerRadiusFraction ?? 0.08);

    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${dw}px`;
    box.style.height = `${dh}px`;
    box.style.borderRadius = `${rad}px`;
    box.style.opacity = String(ov.opacity ?? 1);
    box.classList.toggle('selected', (ov.baseId || ov.id) === appState.selectedOverlayId);

    // Sync video overlay playback (strictly muted B-roll!)
    const vid = box.querySelector('video');
    if (vid) {
      const relS = Math.max(0, (appState.editedPosMs - ov.startMs) / 1000);
      const srcDurS = Math.max(0.5, (ov.sourceDurationMs || 5000) / 1000);
      const targetS = relS % srcDurS;
      if (Math.abs((vid.currentTime || 0) - targetS) > 0.28 || mainVideo.paused) {
        if (vid.readyState >= 1) vid.currentTime = targetS;
      }
      if (!mainVideo.paused && vid.paused) vid.play().catch(() => {});
      else if (mainVideo.paused && !vid.paused) vid.pause();
    }
  }
}

function startPreviewOverlayDrag(ev, baseId) {
  ev.stopPropagation();
  const p = appState.project;
  if (!p) return;
  appState.selectedOverlayId = baseId;
  renderOverlayControls();

  const ov = p.overlays.find((o) => o.id === baseId);
  if (!ov) return;
  const frameRect = $('previewFrame').getBoundingClientRect();
  const startX = ev.clientX;
  const startY = ev.clientY;
  const origCx = ov.centerX;
  const origCy = ov.centerY;

  const onMove = (e) => {
    pushUndo(`ov_pos_${baseId}`);
    ov.centerX = Math.max(0.08, Math.min(0.92, origCx + (e.clientX - startX) / frameRect.width));
    ov.centerY = Math.max(0.08, Math.min(0.92, origCy + (e.clientY - startY) / frameRect.height));
    syncLiveOverlays();
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    scheduleProjectSave();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

// ---- Multi-Track Timeline Rendering & Draggable-Middle Gestures ----

function drawVideoTrack() {
  const p = appState.project;
  if (!p) return;
  const canvas = $('videoTrackCanvas');
  const rect = $('videoTrack').getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.max(2, Math.round(rect.width * dpr));
  canvas.height = Math.max(2, Math.round(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  const dur = Math.max(1, p.metadata.durationMs);

  ctx.clearRect(0, 0, w, h);

  // Kept vs Deleted segments
  for (const seg of p.timelineSegments || []) {
    const x0 = (seg.startMs / dur) * w;
    const x1 = (seg.endMs / dur) * w;
    const sw = Math.max(2, x1 - x0);
    ctx.fillStyle = seg.isDeleted ? '#1a090c' : '#342e59';
    ctx.fillRect(x0, 0, sw, h);

    if (seg.isDeleted) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, 0, sw, h);
      ctx.clip();
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.8)';
      ctx.lineWidth = 3 * dpr;
      for (let hx = x0 - h; hx < x1; hx += 14 * dpr) {
        ctx.beginPath();
        ctx.moveTo(hx, 0);
        ctx.lineTo(hx + h, h);
        ctx.stroke();
      }
      ctx.restore();
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2 * dpr;
      ctx.strokeRect(x0 + 1, 1, sw - 2, h - 2);
    }
    if (x0 > 2) {
      ctx.fillStyle = '#0c0c10';
      ctx.fillRect(x0 - 1, 0, 2.5 * dpr, h);
    }
  }

  // Front / back trim dimmers
  const tsX = ((p.cutConfig.trimStartMs || 0) / dur) * w;
  const teX = ((p.cutConfig.trimEndMs || dur) / dur) * w;
  ctx.fillStyle = 'rgba(8, 8, 12, 0.72)';
  if (tsX > 1) ctx.fillRect(0, 0, tsX, h);
  if (teX < w - 1) ctx.fillRect(teX, 0, w - teX, h);

  // Subtle purple/gold bars along the top edge for applied Punch-In / Push-In Zoom Beats
  for (const zb of p.zoomBeats || []) {
    const zx0 = (zb.startMs / dur) * w;
    const zx1 = (zb.endMs / dur) * w;
    const zw = Math.max(6 * dpr, zx1 - zx0);
    ctx.fillStyle = zb.mode === 'push' ? '#f59e0b' : '#a78bfa';
    ctx.fillRect(zx0, 0, zw, 6 * dpr);
  }

  // Amber draggable Cut Selection Bracket (visible when Cut tab active & bracket enabled)
  if (appState.cutBracketActive && appState.cutSelEndMs > appState.cutSelStartMs) {
    const cx0 = (appState.cutSelStartMs / dur) * w;
    const cx1 = (appState.cutSelEndMs / dur) * w;
    const cw = Math.max(18 * dpr, cx1 - cx0);
    ctx.fillStyle = 'rgba(245, 158, 11, 0.30)';
    ctx.fillRect(cx0, 0, cw, h);
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 2.5 * dpr;
    ctx.strokeRect(cx0 + 1, 1, cw - 2, h - 2);
    // Left & right chunky grab handles
    const hw = 10 * dpr;
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(cx0, 0, hw, h);
    ctx.fillRect(Math.max(cx0, cx0 + cw - hw), 0, hw, h);
    ctx.fillStyle = '#fff';
    ctx.fillRect(cx0 + hw * 0.38, h * 0.25, hw * 0.24, h * 0.5);
    ctx.fillRect(Math.max(cx0, cx0 + cw - hw) + hw * 0.38, h * 0.25, hw * 0.24, h * 0.5);
  }
}

function setupVideoTrackInteraction() {
  const track = $('videoTrack');
  track.addEventListener('pointerdown', (ev) => {
    const p = appState.project;
    if (!p) return;
    const rect = track.getBoundingClientRect();
    const dur = Math.max(1, p.metadata.durationMs);
    const dx = ev.clientX - rect.left;

    // Decide whether user grabbed left handle, right handle, middle of amber cut bracket, or scrub
    let mode = 'scrub';
    if (appState.cutBracketActive) {
      const sx = (appState.cutSelStartMs / dur) * rect.width;
      const ex = (appState.cutSelEndMs / dur) * rect.width;
      const selW = Math.max(1, ex - sx);
      const slop = Math.min(20, selW * 0.28);
      if (Math.abs(dx - sx) <= slop && Math.abs(dx - sx) <= Math.abs(dx - ex)) mode = 'left';
      else if (Math.abs(dx - ex) <= slop) mode = 'right';
      else if (dx >= sx && dx <= ex) mode = 'middle';
    }

    const startClientX = ev.clientX;
    const origS = appState.cutSelStartMs;
    const origE = appState.cutSelEndMs;
    const span = Math.max(250, origE - origS);

    if (mode === 'scrub') {
      const frac = Math.max(0, Math.min(1, dx / rect.width));
      seekToSourceMs(frac * dur);
    }

    const onMove = (e) => {
      const deltaMs = ((e.clientX - startClientX) / rect.width) * dur;
      if (mode === 'scrub') {
        const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        seekToSourceMs(frac * dur);
      } else if (mode === 'left') {
        appState.cutSelStartMs = Math.max(0, Math.min(origE - 250, origS + deltaMs));
        seekToSourceMs(appState.cutSelStartMs);
        updateCutReadout();
        drawVideoTrack();
      } else if (mode === 'right') {
        appState.cutSelEndMs = Math.max(origS + 250, Math.min(dur, origE + deltaMs));
        seekToSourceMs(appState.cutSelEndMs);
        updateCutReadout();
        drawVideoTrack();
      } else if (mode === 'middle') {
        const newS = Math.max(0, Math.min(dur - span, origS + deltaMs));
        appState.cutSelStartMs = newS;
        appState.cutSelEndMs = newS + span;
        seekToSourceMs(newS);
        updateCutReadout();
        drawVideoTrack();
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

function renderOverlayTrack() {
  const p = appState.project;
  const track = $('overlayTrack');
  const host = $('overlayTrackBars');
  if (!p || !p.overlays.length) {
    track.classList.add('hidden');
    return;
  }
  track.classList.remove('hidden');
  host.innerHTML = '';

  const trackW = track.clientWidth || 600;
  const dur = Math.max(1, p.metadata.durationMs);

  for (const ov of p.overlays) {
    const leftPct = (ov.startMs / dur) * 100;
    const widthPct = Math.max((56 / trackW) * 100, ((ov.endMs - ov.startMs) / dur) * 100);
    const bar = document.createElement('div');
    bar.className = `ov-track-bar type-${ov.mediaType === 'video' ? 'video' : 'photo'} ${ov.id === appState.selectedOverlayId ? 'selected' : ''}`;
    bar.style.left = `${Math.min(100 - widthPct, leftPct)}%`;
    bar.style.width = `${widthPct}%`;
    bar.innerHTML = `<span class="ov-handle left"></span>${ov.label}<span class="ov-handle right"></span>`;

    bar.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      appState.selectedOverlayId = ov.id;
      const isLeft = ev.target.classList.contains('left');
      const isRight = ev.target.classList.contains('right');
      const mode = isLeft ? 'left' : isRight ? 'right' : 'middle';
      const rect = track.getBoundingClientRect();
      const startX = ev.clientX;
      const origS = ov.startMs;
      const origE = ov.endMs;
      const span = Math.max(250, origE - origS);

      const onMove = (e) => {
        pushUndo(`ov_time_${ov.id}`);
        const deltaMs = ((e.clientX - startX) / rect.width) * dur;
        if (mode === 'left') {
          ov.startMs = Math.max(0, Math.min(origE - 250, origS + deltaMs));
          seekToSourceMs(ov.startMs);
        } else if (mode === 'right') {
          ov.endMs = Math.max(origS + 250, Math.min(dur, origE + deltaMs));
          seekToSourceMs(ov.endMs);
        } else {
          const newS = Math.max(0, Math.min(dur - span, origS + deltaMs));
          ov.startMs = newS;
          ov.endMs = newS + span;
          seekToSourceMs(newS);
        }
        renderOverlayTrack();
        renderOverlayControls();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        scheduleProjectSave();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      renderOverlayControls();
      renderOverlayTrack();
    });
    host.appendChild(bar);
  }
}

// ---- Inspector Renderers ----

function renderCaptionsList() {
  const p = appState.project;
  const list = $('cuesList');
  list.innerHTML = '';
  if (!p) return;

  const remapped = getRemappedCues();
  const hiddenCount = Math.max(0, (p.cues || []).length - remapped.length);
  $('btnDownloadSrt').disabled = remapped.length === 0;
  $('captionsSummary').textContent = remapped.length
    ? `${remapped.length} synced cues${hiddenCount ? ` (${hiddenCount} cut cues hidden)` : ''} • Click a word to accent in gold/purple`
    : 'Click Auto-Caption to run local WhisperX word alignment.';

  for (const cue of remapped) {
    const start = cue.words?.[0]?.startMs ?? 0;
    const end = cue.words?.[cue.words.length - 1]?.endMs ?? start + 400;
    const card = document.createElement('div');
    card.className = 'cue-card';
    card.dataset.start = start;
    card.dataset.end = end;

    const head = document.createElement('div');
    head.className = 'cue-head';
    head.innerHTML = `<span>${formatTime(start)} → ${formatTime(end)}</span>`;

    const actions = document.createElement('div');
    actions.className = 'row-gap';

    const editBtn = document.createElement('button');
    editBtn.className = 'mini-btn';
    editBtn.textContent = 'Edit';
    editBtn.onclick = (e) => {
      e.stopPropagation();
      const baseId = cue.id.split('__part')[0];
      const srcCue = p.cues.find((c) => c.id === baseId);
      if (!srcCue) return;
      const currentText = srcCue.words.map((w) => w.text).join(' ');
      const updated = window.prompt('Edit caption phrase:', currentText);
      if (!updated || !updated.trim()) return;
      pushUndo();
      const parts = updated.trim().split(/\s+/);
      if (parts.length === srcCue.words.length) {
        srcCue.words.forEach((w, i) => { w.text = parts[i]; });
      } else {
        const s0 = srcCue.words[0].startMs;
        const e0 = Math.max(srcCue.words[srcCue.words.length - 1].endMs, s0 + parts.length * 120);
        const totalChars = parts.reduce((a, b) => a + Math.max(1, b.length), 0);
        let cur = s0;
        srcCue.words = parts.map((txt, idx) => {
          const share = (e0 - s0) * (Math.max(1, txt.length) / totalChars);
          const ws = Math.round(cur);
          const we = idx === parts.length - 1 ? e0 : Math.max(ws + 60, Math.round(cur + share));
          cur += share;
          return { id: `${srcCue.id}_e_${idx}`, text: txt, startMs: ws, endMs: we, emphasized: false };
        });
      }
      scheduleProjectSave();
      refreshAllUi();
    };

    const delBtn = document.createElement('button');
    delBtn.className = 'mini-btn danger-outline';
    delBtn.textContent = '×';
    delBtn.onclick = (e) => {
      e.stopPropagation();
      pushUndo();
      const baseId = cue.id.split('__part')[0];
      p.cues = p.cues.filter((c) => c.id !== baseId);
      scheduleProjectSave();
      refreshAllUi();
    };

    actions.append(editBtn, delBtn);
    head.appendChild(actions);

    const wordsWrap = document.createElement('div');
    wordsWrap.className = 'cue-words';
    for (const w of cue.words || []) {
      const chip = document.createElement('button');
      chip.className = `word-chip ${w.emphasized ? 'emp' : ''}`;
      chip.textContent = w.text;
      chip.onclick = (e) => {
        e.stopPropagation();
        pushUndo();
        const baseId = cue.id.split('__part')[0];
        const srcCue = p.cues.find((c) => c.id === baseId);
        const srcWord = srcCue?.words.find((sw) => sw.id === w.id);
        if (srcWord) srcWord.emphasized = !srcWord.emphasized;
        scheduleProjectSave();
        refreshAllUi();
      };
      wordsWrap.appendChild(chip);
    }

    card.onclick = () => seekToEditedMs(start);
    card.append(head, wordsWrap);
    list.appendChild(card);
  }
}

const HOOK_POS_PRESETS = {
  top_center: { label: 'Top Center', x: 0.50, y: 0.16 },
  upper_left: { label: 'Upper Left', x: 0.28, y: 0.16 },
  center: { label: 'Center', x: 0.50, y: 0.44 },
  above_captions: { label: 'Above Captions', x: 0.50, y: 0.58 },
};

function getHookStyleDefaults(style) {
  return {
    x: Number(style?.hookPositionX ?? 0.50),
    y: Number(style?.hookPositionY ?? 0.16),
    scale: Number(style?.hookScale ?? 1.0),
    durMs: Number(style?.hookDurationMs ?? 2800),
  };
}

function matchHookPresetKey(style) {
  const { x, y } = getHookStyleDefaults(style);
  for (const [key, val] of Object.entries(HOOK_POS_PRESETS)) {
    if (Math.abs(x - val.x) <= 0.03 && Math.abs(y - val.y) <= 0.03) return key;
  }
  return null;
}

function ensurePlayheadInsideHookWindow() {
  const p = appState.project;
  if (!p) return;
  const { durMs } = getHookStyleDefaults(p.style);
  if (appState.editedPosMs > durMs - 150) {
    seekToEditedMs(Math.min(500, Math.round(durMs / 3)));
  }
}

function isCutRangeApplied(segments, startMs, endMs) {
  const span = Math.max(1, endMs - startMs);
  let deletedOverlap = 0;
  for (const seg of segments || []) {
    if (!seg.isDeleted) continue;
    const os = Math.max(startMs, seg.startMs);
    const oe = Math.min(endMs, seg.endMs);
    if (oe > os) deletedOverlap += (oe - os);
  }
  return deletedOverlap >= span * 0.70;
}

function undoCutRange(startMs, endMs) {
  const p = appState.project;
  if (!p) return;
  const overlapping = (p.timelineSegments || []).filter(
    (seg) => seg.isDeleted && Math.min(seg.endMs, endMs) > Math.max(seg.startMs, startMs),
  );
  if (!overlapping.length) return;
  pushUndo();
  let segs = p.timelineSegments;
  for (const seg of overlapping) {
    segs = toggleSegmentDeleted(segs, seg.id);
  }
  p.timelineSegments = segs;
  placeCutBracketOnNextKeptSegment();
  scheduleProjectSave();
  refreshAllUi();
  showToast(`Restored ${formatTime(startMs)}–${formatTime(endMs)} seamlessly!`);
}

function renderAiDirectorPanel() {
  const p = appState.project;
  const wrap = $('aiResults');
  if (!p || !p.aiDirector) {
    wrap.classList.add('hidden');
    wrap.innerHTML = '';
    return;
  }
  const ai = p.aiDirector;
  wrap.classList.remove('hidden');
  wrap.innerHTML = '';

  // Active Skills strip (if present)
  if (ai.activeSkills?.length) {
    const skillBar = document.createElement('div');
    skillBar.className = 'skill-strip';
    skillBar.innerHTML = ai.activeSkills
      .map((s) => `<span class="skill-pill">⚡ ${escapeHtml(s)}</span>`)
      .join('');
    wrap.appendChild(skillBar);
  }

  // 1. Suggested Cuts (with live Applied + Undo states!)
  const cuts = ai.suggestedCuts || [];
  const appliedFlags = cuts.map((c) => isCutRangeApplied(p.timelineSegments, c.startMs, c.endMs));
  const appliedCount = appliedFlags.filter(Boolean).length;
  const allCutsApplied = cuts.length > 0 && appliedCount === cuts.length;

  const cutsBlock = document.createElement('div');
  cutsBlock.className = 'panel-block';
  let bulkBtnsHtml = '';
  if (cuts.length) {
    if (allCutsApplied) {
      bulkBtnsHtml = `
        <div class="row-gap">
          <span class="btn-applied">✓ All Applied</span>
          <button id="btnUndoAllAiCuts" class="btn-undo-pill">↩ Undo All</button>
        </div>`;
    } else if (appliedCount > 0) {
      bulkBtnsHtml = `
        <div class="row-gap">
          <button id="btnApplyAllAiCuts" class="btn-danger compact-btn">Apply Remaining (${cuts.length - appliedCount})</button>
          <button id="btnUndoAllAiCuts" class="btn-undo-pill">↩ Undo</button>
        </div>`;
    } else {
      bulkBtnsHtml = `<button id="btnApplyAllAiCuts" class="btn-danger compact-btn">Apply All</button>`;
    }
  }
  cutsBlock.innerHTML = `
    <div class="row-between">
      <strong class="section-title">Suggested Cuts (${appliedCount}/${cuts.length} applied)</strong>
      ${bulkBtnsHtml}
    </div>
  `;
  if (!cuts.length) {
    cutsBlock.innerHTML += '<p class="muted-small">Clean delivery — no bad takes or false starts to remove!</p>';
  } else {
    cuts.forEach((c, idx) => {
      const isApplied = appliedFlags[idx];
      const item = document.createElement('div');
      item.className = `ai-cut-item ${isApplied ? 'applied' : ''}`;
      item.innerHTML = `
        <div class="row-between">
          <strong style="font-size:12px;color:${isApplied ? '#34d399' : '#fca5a5'}">${escapeHtml(c.label || 'Cut')} (${formatTime(c.startMs)}–${formatTime(c.endMs)})</strong>
          <div class="row-gap">
            <button class="mini-btn" data-jump="${c.startMs}">Jump</button>
            ${isApplied
              ? '<span class="btn-applied">✓ Applied</span><button class="btn-undo-pill" data-undo-cut="1">↩ Undo</button>'
              : `<button class="mini-btn danger-outline" data-cut-s="${c.startMs}" data-cut-e="${c.endMs}">Cut</button>`}
          </div>
        </div>
        <div class="muted-small">${escapeHtml(c.reason || '')}</div>
      `;
      item.querySelector('[data-jump]').onclick = () => seekToSourceMs(c.startMs);
      const cutBtn = item.querySelector('[data-cut-s]');
      if (cutBtn) cutBtn.onclick = () => applyMiddleCut(c.startMs, c.endMs);
      const undoCutBtn = item.querySelector('[data-undo-cut]');
      if (undoCutBtn) undoCutBtn.onclick = () => undoCutRange(c.startMs, c.endMs);
      cutsBlock.appendChild(item);
    });
  }
  wrap.appendChild(cutsBlock);

  const applyAllBtn = cutsBlock.querySelector('#btnApplyAllAiCuts');
  if (applyAllBtn) {
    applyAllBtn.onclick = () => {
      pushUndo();
      let segs = p.timelineSegments;
      for (const c of cuts) {
        if (!isCutRangeApplied(segs, c.startMs, c.endMs)) {
          segs = cutRange(segs, c.startMs, c.endMs);
        }
      }
      p.timelineSegments = segs;
      placeCutBracketOnNextKeptSegment();
      scheduleProjectSave();
      refreshAllUi();
      showToast(`Applied ${cuts.length} AI cut suggestions!`);
    };
  }
  const undoAllBtn = cutsBlock.querySelector('#btnUndoAllAiCuts');
  if (undoAllBtn) {
    undoAllBtn.onclick = () => {
      pushUndo();
      let segs = p.timelineSegments;
      for (const c of cuts) {
        const overlapping = segs.filter(
          (seg) => seg.isDeleted && Math.min(seg.endMs, c.endMs) > Math.max(seg.startMs, c.startMs),
        );
        for (const seg of overlapping) {
          segs = toggleSegmentDeleted(segs, seg.id);
        }
      }
      p.timelineSegments = segs;
      placeCutBracketOnNextKeptSegment();
      scheduleProjectSave();
      refreshAllUi();
      showToast('Undid AI cut suggestions!');
    };
  }

  // 2. Word Fixes & Purple/Gold Emphasis Highlights (with ✓ Applied + Undo!)
  const isPolishApplied = Boolean(ai.polishApplied);
  const polishBlock = document.createElement('div');
  polishBlock.className = 'panel-block';
  polishBlock.innerHTML = `
    <div class="row-between">
      <strong class="section-title">Caption Polish &amp; Highlights</strong>
      <div class="row-gap">
        ${isPolishApplied
          ? '<span class="btn-applied">✓ Applied</span><button id="btnUndoAiPolish" class="btn-undo-pill">↩ Undo</button>'
          : '<button id="btnApplyAiPolish" class="btn-primary compact-btn">Apply</button>'}
      </div>
    </div>
    <p class="muted-small">${isPolishApplied ? 'Applied: ' : ''}${(ai.wordFixes || []).length} typo fixes • ${(ai.emphasisWordIds || []).length} purple/gold punch words${isPolishApplied ? ' active in Captions.' : ' selected.'}</p>
  `;
  const btnApplyPolish = polishBlock.querySelector('#btnApplyAiPolish');
  if (btnApplyPolish) {
    btnApplyPolish.onclick = () => {
      pushUndo();
      const fixMap = new Map((ai.wordFixes || []).map((f) => [f.wordId, f.fixedText]));
      const empSet = new Set(ai.emphasisWordIds || []);
      const preSnapshot = {};
      for (const cue of p.cues || []) {
        for (const w of cue.words || []) {
          if (fixMap.has(w.id) || empSet.has(w.id)) {
            preSnapshot[w.id] = { text: w.text, emphasized: Boolean(w.emphasized) };
          }
          if (fixMap.has(w.id)) w.text = fixMap.get(w.id);
          if (empSet.has(w.id)) w.emphasized = true;
        }
      }
      ai.prePolishWords = preSnapshot;
      ai.polishApplied = true;
      scheduleProjectSave();
      refreshAllUi();
      showToast('Caption polish & purple/gold highlights applied!');
    };
  }
  const btnUndoPolish = polishBlock.querySelector('#btnUndoAiPolish');
  if (btnUndoPolish) {
    btnUndoPolish.onclick = () => {
      pushUndo();
      const prev = ai.prePolishWords || {};
      const empSet = new Set(ai.emphasisWordIds || []);
      for (const cue of p.cues || []) {
        for (const w of cue.words || []) {
          if (prev[w.id]) {
            w.text = prev[w.id].text;
            w.emphasized = prev[w.id].emphasized;
          } else if (empSet.has(w.id)) {
            w.emphasized = false;
          }
        }
      }
      ai.polishApplied = false;
      scheduleProjectSave();
      refreshAllUi();
      showToast('Reverted caption polish & highlights!');
    };
  }
  wrap.appendChild(polishBlock);

  // 3. Opening Hook Headline (3-variant picker + ✓ Enabled + Disable + inline Hook Placement!)
  const hookOptions = (Array.isArray(ai.openingHooks) && ai.openingHooks.length)
    ? ai.openingHooks
    : (ai.openingHook ? [{ text: ai.openingHook, angle: 'Primary', recommendedPlacement: 'top_center' }] : []);

  if (hookOptions.length) {
    const isHookEnabled = Boolean(p.style.showOpeningHook && (p.style.openingHookText || '').trim());
    const hookCfg = getHookStyleDefaults(p.style);
    const activePreset = matchHookPresetKey(p.style);
    const activeHookText = (p.style.openingHookText || '').trim();
    const hookBlock = document.createElement('div');
    hookBlock.className = 'panel-block';
    hookBlock.innerHTML = `
      <div class="row-between">
        <strong class="section-title">Opening Hook (${hookOptions.length} options)</strong>
        <div class="row-gap">
          ${isHookEnabled
            ? '<span class="btn-applied">✓ Enabled</span><button id="btnDisableAiHook" class="btn-undo-pill">↩ Disable</button>'
            : '<button id="btnApplyAiHook" class="btn-primary compact-btn">Enable Hook</button>'}
        </div>
      </div>
      ${ai.hookCritique ? `<p class="muted-small" style="color:#d8b4fe">${escapeHtml(ai.hookCritique)}</p>` : ''}
      <div class="hook-variants">
        ${hookOptions.map((h, i) => {
          const isSelected = isHookEnabled && activeHookText === h.text.trim();
          const placeLabel = HOOK_POS_PRESETS[h.recommendedPlacement]?.label || 'Top Center';
          return `
            <button class="hook-variant-btn ${isSelected ? 'active' : ''}" data-hook-idx="${i}">
              <div class="hook-variant-meta">
                <span>${escapeHtml(h.angle || 'Hook')}</span>
                <span style="color:${isSelected ? '#34d399' : '#9ca3af'}">${isSelected ? '✓ Active' : escapeHtml(placeLabel)}</span>
              </div>
              <div class="hook-variant-text">"${escapeHtml(h.text)}"</div>
            </button>`;
        }).join('')}
      </div>
      ${isHookEnabled ? `
        <div class="hook-placement-box">
          <label class="field-label">Hook Placement</label>
          <div class="pill-group" id="aiHookPosPills">
            ${Object.entries(HOOK_POS_PRESETS).map(([k, v]) => `
              <button class="pill-btn ${activePreset === k ? 'active' : ''}" data-ai-hook-pos="${k}">${v.label}</button>
            `).join('')}
          </div>
          <div class="slider-row">
            <label>Vertical Position</label><span id="aiValHookY">${Math.round(hookCfg.y * 100)}%</span>
          </div>
          <input id="aiRngHookY" type="range" min="0.08" max="0.82" step="0.01" value="${hookCfg.y}" />
          <div class="slider-row">
            <label>Horizontal Position</label><span id="aiValHookX">${Math.round(hookCfg.x * 100)}%</span>
          </div>
          <input id="aiRngHookX" type="range" min="0.18" max="0.82" step="0.01" value="${hookCfg.x}" />
          <div class="slider-row">
            <label>Size</label><span id="aiValHookScale">${Math.round(hookCfg.scale * 100)}%</span>
          </div>
          <input id="aiRngHookScale" type="range" min="0.70" max="1.45" step="0.02" value="${hookCfg.scale}" />
          <div class="slider-row">
            <label>Duration</label><span id="aiValHookDur">${(hookCfg.durMs / 1000).toFixed(1)}s</span>
          </div>
          <input id="aiRngHookDur" type="range" min="1200" max="6000" step="100" value="${hookCfg.durMs}" />
        </div>
      ` : '<p class="muted-small">Click any hook option above (or Enable Hook) to place &amp; fine-tune it on screen.</p>'}
    `;

    const applyHookOption = (opt, autoPlace = true) => {
      pushUndo();
      p.style.openingHookText = opt.text;
      p.style.showOpeningHook = true;
      if (autoPlace && opt.recommendedPlacement && HOOK_POS_PRESETS[opt.recommendedPlacement]) {
        p.style.hookPositionX = HOOK_POS_PRESETS[opt.recommendedPlacement].x;
        p.style.hookPositionY = HOOK_POS_PRESETS[opt.recommendedPlacement].y;
      } else {
        if (p.style.hookPositionX == null) p.style.hookPositionX = 0.50;
        if (p.style.hookPositionY == null) p.style.hookPositionY = 0.16;
      }
      if (p.style.hookScale == null) p.style.hookScale = 1.0;
      if (p.style.hookDurationMs == null) p.style.hookDurationMs = 2800;
      scheduleProjectSave();
      refreshAllUi();
      seekToEditedMs(500);
      showToast(`Hook active: "${opt.text}"`);
    };

    const enableBtn = hookBlock.querySelector('#btnApplyAiHook');
    if (enableBtn) {
      enableBtn.onclick = () => applyHookOption(hookOptions[0], true);
    }

    hookBlock.querySelectorAll('[data-hook-idx]').forEach((btn) => {
      btn.onclick = () => {
        const opt = hookOptions[Number(btn.dataset.hookIdx)];
        if (opt) applyHookOption(opt, !isHookEnabled);
      };
    });

    const disableBtn = hookBlock.querySelector('#btnDisableAiHook');
    if (disableBtn) {
      disableBtn.onclick = () => {
        pushUndo();
        p.style.showOpeningHook = false;
        scheduleProjectSave();
        refreshAllUi();
        showToast('Opening hook disabled');
      };
    }

    hookBlock.querySelectorAll('[data-ai-hook-pos]').forEach((b) => {
      b.onclick = () => {
        const preset = HOOK_POS_PRESETS[b.dataset.aiHookPos];
        if (!preset) return;
        pushUndo();
        p.style.hookPositionX = preset.x;
        p.style.hookPositionY = preset.y;
        ensurePlayheadInsideHookWindow();
        scheduleProjectSave();
        refreshAllUi();
      };
    });

    const aiRngY = hookBlock.querySelector('#aiRngHookY');
    if (aiRngY) {
      aiRngY.oninput = (e) => {
        pushUndo('hook_layout');
        p.style.hookPositionY = Number(e.target.value);
        hookBlock.querySelector('#aiValHookY').textContent = `${Math.round(p.style.hookPositionY * 100)}%`;
        ensurePlayheadInsideHookWindow();
        renderStyleControls();
        drawPlayheadAndCanvas();
        scheduleProjectSave();
      };
    }
    const aiRngX = hookBlock.querySelector('#aiRngHookX');
    if (aiRngX) {
      aiRngX.oninput = (e) => {
        pushUndo('hook_layout');
        p.style.hookPositionX = Number(e.target.value);
        hookBlock.querySelector('#aiValHookX').textContent = `${Math.round(p.style.hookPositionX * 100)}%`;
        ensurePlayheadInsideHookWindow();
        renderStyleControls();
        drawPlayheadAndCanvas();
        scheduleProjectSave();
      };
    }
    const aiRngScale = hookBlock.querySelector('#aiRngHookScale');
    if (aiRngScale) {
      aiRngScale.oninput = (e) => {
        pushUndo('hook_layout');
        p.style.hookScale = Number(e.target.value);
        hookBlock.querySelector('#aiValHookScale').textContent = `${Math.round(p.style.hookScale * 100)}%`;
        ensurePlayheadInsideHookWindow();
        renderStyleControls();
        drawPlayheadAndCanvas();
        scheduleProjectSave();
      };
    }
    const aiRngDur = hookBlock.querySelector('#aiRngHookDur');
    if (aiRngDur) {
      aiRngDur.oninput = (e) => {
        pushUndo('hook_layout');
        p.style.hookDurationMs = Number(e.target.value);
        hookBlock.querySelector('#aiValHookDur').textContent = `${(p.style.hookDurationMs / 1000).toFixed(1)}s`;
        ensurePlayheadInsideHookWindow();
        renderStyleControls();
        drawPlayheadAndCanvas();
        scheduleProjectSave();
      };
    }

    wrap.appendChild(hookBlock);
  }

  // 4. B-Roll & Zoom Beats (One-click Apply / Undo for Punch-In & Push-In zooms + 1-click Add Media for overlays!)
  if (ai.brollSuggestions?.length) {
    const dur = Math.max(1000, p.metadata.durationMs);
    const classified = ai.brollSuggestions.map((b, idx) => {
      const startMs = Math.max(0, Math.min(dur - 400, Math.round(b.timeMs || 0)));
      const idea = String(b.visualIdea || '');
      const rawType = String(b.actionType || '').toLowerCase();
      let actionType = ['punch_in', 'push_in', 'overlay'].includes(rawType) ? rawType : '';
      if (!actionType) {
        if (/\b(push[\s-]?in|slow[\s-]?zoom|gradual[\s-]?zoom)\b/i.test(idea)) actionType = 'push_in';
        else if (/\b(punch[\s-]?in|zoom|crop[\s-]?in|close[\s-]?up)\b/i.test(idea)) actionType = 'punch_in';
        else actionType = 'overlay';
      }
      const isZoom = actionType === 'punch_in' || actionType === 'push_in';
      const mode = actionType === 'push_in' ? 'push' : 'punch';
      const endMs = Math.min(dur, Math.max(startMs + 1200, Math.round(b.endMs || (startMs + 3000))));
      const scale = Math.max(1.06, Math.min(1.25, Number(b.zoomScale || (mode === 'push' ? 1.10 : 1.12))));
      const key = `ai_${idx}_${startMs}_${mode}`;
      return { raw: b, idx, isZoom, mode, startMs, endMs, scale, idea, key };
    });

    const zoomBeatsArr = p.zoomBeats || [];
    const findZoomMatch = (item) => zoomBeatsArr.find(
      (zb) => zb.sourceBeatKey === item.key || (Math.abs(zb.startMs - item.startMs) <= 350 && Math.abs(zb.endMs - item.endMs) <= 600),
    );

    const zoomSuggestions = classified.filter((c) => c.isZoom);
    const appliedZoomCount = zoomSuggestions.filter((c) => Boolean(findZoomMatch(c))).length;
    const allZoomsApplied = zoomSuggestions.length > 0 && appliedZoomCount === zoomSuggestions.length;

    const brBlock = document.createElement('div');
    brBlock.className = 'panel-block';
    let bulkZoomHtml = '';
    if (zoomSuggestions.length) {
      if (allZoomsApplied) {
        bulkZoomHtml = `
          <div class="row-gap">
            <span class="btn-applied">✓ Zooms Applied</span>
            <button id="btnUndoAllZooms" class="btn-undo-pill">↩ Undo All</button>
          </div>`;
      } else if (appliedZoomCount > 0) {
        bulkZoomHtml = `
          <div class="row-gap">
            <button id="btnApplyAllZooms" class="btn-primary compact-btn">Apply Remaining (${zoomSuggestions.length - appliedZoomCount})</button>
            <button id="btnUndoAllZooms" class="btn-undo-pill">↩ Undo</button>
          </div>`;
      } else {
        bulkZoomHtml = `<button id="btnApplyAllZooms" class="btn-primary compact-btn">Apply All Zooms (${zoomSuggestions.length})</button>`;
      }
    }

    brBlock.innerHTML = `
      <div class="row-between">
        <strong class="section-title">B-Roll &amp; Zoom Beats</strong>
        ${bulkZoomHtml}
      </div>
    `;

    for (const item of classified) {
      const existingZoom = item.isZoom ? findZoomMatch(item) : null;
      const card = document.createElement('div');
      card.className = `ai-beat-item ${existingZoom ? 'applied' : ''}`;
      const badgeHtml = item.isZoom
        ? `<span class="beat-type-badge zoom">⚡ ${item.mode === 'push' ? 'Push-In' : 'Punch-In'} ${item.scale.toFixed(2)}x</span>`
        : `<span class="beat-type-badge overlay">🖼 Overlay</span>`;
      const timeLabel = item.isZoom
        ? `${formatTime(item.startMs)}–${formatTime(item.endMs)}`
        : formatTime(item.startMs);

      let actionHtml = '';
      if (item.isZoom) {
        actionHtml = existingZoom
          ? '<span class="btn-applied">✓ Applied</span><button class="btn-undo-pill" data-undo-zoom="1">↩ Undo</button>'
          : '<button class="btn-primary mini-btn" data-apply-zoom="1">Apply</button>';
      } else {
        actionHtml = '<button class="mini-btn" data-add-media="1">+ Add Media</button>';
      }

      card.innerHTML = `
        <div class="row-between">
          <div class="row-gap">
            ${badgeHtml}
            <strong style="font-size:11.5px;color:${existingZoom ? '#34d399' : '#f59e0b'}">${timeLabel}</strong>
          </div>
          <div class="row-gap">
            <button class="mini-btn" data-jump-beat="1">Jump</button>
            ${actionHtml}
          </div>
        </div>
        <div class="muted-small">${escapeHtml(item.idea)}</div>
      `;

      card.querySelector('[data-jump-beat]').onclick = () => {
        seekToSourceMs(Math.max(0, item.startMs - 500));
        if (!item.isZoom) switchTab('cut');
      };

      const applyBtn = card.querySelector('[data-apply-zoom]');
      if (applyBtn) {
        applyBtn.onclick = () => {
          pushUndo();
          if (!Array.isArray(p.zoomBeats)) p.zoomBeats = [];
          p.zoomBeats.push({
            id: `zb_${Date.now().toString(36)}_${item.idx}`,
            sourceBeatKey: item.key,
            startMs: item.startMs,
            endMs: item.endMs,
            scale: item.scale,
            mode: item.mode,
            label: item.mode === 'push' ? 'Push-In' : 'Punch-In',
          });
          scheduleProjectSave();
          refreshAllUi();
          // Preview straight across the zoom beat!
          seekToSourceMs(Math.max(0, item.startMs - 800));
          mainVideo.play().catch(() => {});
          showToast(`Applied ${item.mode === 'push' ? 'smooth push-in' : 'punch-in'} (${item.scale.toFixed(2)}x) at ${formatTime(item.startMs)}!`);
        };
      }

      const undoBtn = card.querySelector('[data-undo-zoom]');
      if (undoBtn && existingZoom) {
        undoBtn.onclick = () => {
          pushUndo();
          p.zoomBeats = (p.zoomBeats || []).filter((zb) => zb.id !== existingZoom.id);
          scheduleProjectSave();
          refreshAllUi();
          showToast('Removed zoom beat');
        };
      }

      const addMediaBtn = card.querySelector('[data-add-media]');
      if (addMediaBtn) {
        addMediaBtn.onclick = () => {
          seekToSourceMs(item.startMs);
          switchTab('cut');
          $('fileOverlayInput').click();
        };
      }

      brBlock.appendChild(card);
    }

    const applyAllZoomsBtn = brBlock.querySelector('#btnApplyAllZooms');
    if (applyAllZoomsBtn) {
      applyAllZoomsBtn.onclick = () => {
        pushUndo();
        if (!Array.isArray(p.zoomBeats)) p.zoomBeats = [];
        let added = 0;
        for (const item of zoomSuggestions) {
          if (!findZoomMatch(item)) {
            p.zoomBeats.push({
              id: `zb_${Date.now().toString(36)}_${item.idx}`,
              sourceBeatKey: item.key,
              startMs: item.startMs,
              endMs: item.endMs,
              scale: item.scale,
              mode: item.mode,
              label: item.mode === 'push' ? 'Push-In' : 'Punch-In',
            });
            added++;
          }
        }
        scheduleProjectSave();
        refreshAllUi();
        if (zoomSuggestions[0]) {
          seekToSourceMs(Math.max(0, zoomSuggestions[0].startMs - 800));
          mainVideo.play().catch(() => {});
        }
        showToast(`Applied ${added} punch-in/zoom beat${added === 1 ? '' : 's'}!`);
      };
    }

    const undoAllZoomsBtn = brBlock.querySelector('#btnUndoAllZooms');
    if (undoAllZoomsBtn) {
      undoAllZoomsBtn.onclick = () => {
        pushUndo();
        const aiKeys = new Set(zoomSuggestions.map((z) => z.key));
        p.zoomBeats = (p.zoomBeats || []).filter((zb) => !aiKeys.has(zb.sourceBeatKey) && !zoomSuggestions.some(
          (item) => Math.abs(zb.startMs - item.startMs) <= 350 && Math.abs(zb.endMs - item.endMs) <= 600,
        ));
        scheduleProjectSave();
        refreshAllUi();
        showToast('Undid AI zoom beats');
      };
    }

    wrap.appendChild(brBlock);
  }

  // 5. Ready-to-Post Shorts Copy (with per-platform tabs when available!)
  if (ai.postCopy?.title || ai.postCopy?.description || ai.postCopy?.platforms) {
    const copyBlock = document.createElement('div');
    copyBlock.className = 'panel-block';
    const plat = ai.postCopy.platforms || {};
    const defaultTags = (ai.postCopy.hashtags || []).join(' ');
    const tabs = [
      {
        id: 'all',
        label: 'All',
        title: ai.postCopy.title || '',
        body: ai.postCopy.description || '',
        tags: defaultTags,
      },
    ];
    if (plat.youtube) {
      tabs.push({
        id: 'youtube',
        label: 'YT Shorts',
        title: plat.youtube.title || ai.postCopy.title || '',
        body: plat.youtube.description || ai.postCopy.description || '',
        tags: (plat.youtube.hashtags || ai.postCopy.hashtags || []).join(' '),
      });
    }
    if (plat.instagram) {
      tabs.push({
        id: 'instagram',
        label: 'IG Reels',
        title: '',
        body: plat.instagram.caption || ai.postCopy.description || '',
        tags: (plat.instagram.hashtags || ai.postCopy.hashtags || []).join(' '),
      });
    }
    if (plat.facebook) {
      tabs.push({
        id: 'facebook',
        label: 'FB Reels',
        title: plat.facebook.title || ai.postCopy.title || '',
        body: plat.facebook.caption || ai.postCopy.description || '',
        tags: (plat.facebook.hashtags || ai.postCopy.hashtags || []).join(' '),
      });
    }
    if (plat.tiktok) {
      tabs.push({
        id: 'tiktok',
        label: 'TikTok',
        title: plat.tiktok.title || '',
        body: plat.tiktok.caption || ai.postCopy.description || '',
        tags: (plat.tiktok.hashtags || ai.postCopy.hashtags || []).join(' '),
      });
    }

    let selectedCopyTab = tabs[0];
    const renderCopyTabContent = () => {
      const t = selectedCopyTab;
      copyBlock.querySelector('#copyPreviewTitle').textContent = t.title;
      copyBlock.querySelector('#copyPreviewTitle').classList.toggle('hidden', !t.title);
      copyBlock.querySelector('#copyPreviewBody').textContent = t.body;
      copyBlock.querySelector('#copyPreviewTags').textContent = t.tags;
      copyBlock.querySelectorAll('.copy-tab-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.copyTab === t.id);
      });
    };

    copyBlock.innerHTML = `
      <div class="row-between">
        <strong class="section-title">Ready-to-Post Copy</strong>
        <button id="btnCopyPost" class="mini-btn">Copy</button>
      </div>
      ${tabs.length > 1 ? `<div class="copy-tabs">${tabs.map((t) => `<button class="copy-tab-btn" data-copy-tab="${t.id}">${t.label}</button>`).join('')}</div>` : ''}
      <div id="copyPreviewTitle" style="font-size:13px;font-weight:800"></div>
      <div id="copyPreviewBody" class="muted-small"></div>
      <div id="copyPreviewTags" style="font-size:11px;color:#a78bfa;font-weight:700"></div>
    `;
    renderCopyTabContent();
    copyBlock.querySelectorAll('.copy-tab-btn').forEach((b) => {
      b.onclick = () => {
        const found = tabs.find((x) => x.id === b.dataset.copyTab);
        if (found) {
          selectedCopyTab = found;
          renderCopyTabContent();
        }
      };
    });
    copyBlock.querySelector('#btnCopyPost').onclick = async () => {
      const t = selectedCopyTab;
      const full = [t.title, t.body, t.tags].filter(Boolean).join('\n\n').trim();
      await navigator.clipboard.writeText(full);
      showToast(`Copied ${t.label} copy & hashtags!`);
    };
    wrap.appendChild(copyBlock);
  }
}

function renderStyleControls() {
  const p = appState.project;
  const grid = $('presetGrid');
  grid.innerHTML = '';
  for (const preset of Object.values(CAPTION_PRESETS)) {
    const btn = document.createElement('button');
    btn.className = `preset-card ${p?.style?.preset === preset.id ? 'active' : ''}`;
    btn.innerHTML = `
      <div class="preset-title"><span class="preset-dot" style="background:${preset.accent}"></span>${preset.name}</div>
      <div class="preset-sub">${preset.subtitle}</div>
    `;
    btn.onclick = () => {
      if (!p) return;
      pushUndo();
      p.style.preset = preset.id;
      scheduleProjectSave();
      refreshAllUi();
    };
    grid.appendChild(btn);
  }

  if (!p) return;
  $('rngFontSize').value = p.style.fontSizeScale;
  $('valFontSize').textContent = `${Math.round(p.style.fontSizeScale * 100)}%`;
  $('rngVertPos').value = p.style.verticalPosition;
  $('valVertPos').textContent = `${Math.round(p.style.verticalPosition * 100)}%`;
  $('rngMaxWords').value = p.style.maxWordsPerCue;
  $('valMaxWords').textContent = `${p.style.maxWordsPerCue} words`;
  $('chkUppercase').checked = Boolean(p.style.uppercase);
  $('chkSafeZones').checked = Boolean(p.style.showSafeZones);
  $('chkShowHook').checked = Boolean(p.style.showOpeningHook);
  syncCaptionsToggleUi();
  $('txtHookHeadline').value = p.style.openingHookText || '';

  const hookCfg = getHookStyleDefaults(p.style);
  const activeHookPreset = matchHookPresetKey(p.style);
  $('rngHookY').value = hookCfg.y;
  $('valHookY').textContent = `${Math.round(hookCfg.y * 100)}%`;
  $('rngHookX').value = hookCfg.x;
  $('valHookX').textContent = `${Math.round(hookCfg.x * 100)}%`;
  $('rngHookScale').value = hookCfg.scale;
  $('valHookScale').textContent = `${Math.round(hookCfg.scale * 100)}%`;
  $('rngHookDur').value = hookCfg.durMs;
  $('valHookDur').textContent = `${(hookCfg.durMs / 1000).toFixed(1)}s`;
  document.querySelectorAll('#hookPosPills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.hookPos === activeHookPreset);
  });

  document.querySelectorAll('#colorModePills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.color === (p.cutConfig.colorMode || 'normal'));
  });
}

function updateCutReadout() {
  $('cutRangeReadout').textContent = `${formatTime(appState.cutSelStartMs)} – ${formatTime(appState.cutSelEndMs)}`;
}

function renderCutControls() {
  const p = appState.project;
  if (!p) return;
  const dur = Math.max(1000, p.metadata.durationMs);
  updateCutReadout();

  // Removed cut chips with true lossless coalesced Undo!
  const removedWrap = $('removedCutsWrap');
  removedWrap.innerHTML = '';
  const deletedSegs = (p.timelineSegments || []).filter((s) => s.isDeleted);
  for (const seg of deletedSegs) {
    const chip = document.createElement('span');
    chip.className = 'cut-chip';
    chip.innerHTML = `✂ ${formatTime(seg.startMs)}–${formatTime(seg.endMs)} <button>Undo</button>`;
    chip.querySelector('button').onclick = () => {
      pushUndo();
      p.timelineSegments = toggleSegmentDeleted(p.timelineSegments, seg.id);
      scheduleProjectSave();
      refreshAllUi();
      showToast('Cut restored seamlessly!');
    };
    removedWrap.appendChild(chip);
  }

  // Trim sliders
  $('rngTrimStart').max = dur;
  $('rngTrimEnd').max = dur;
  $('rngTrimStart').value = p.cutConfig.trimStartMs || 0;
  $('rngTrimEnd').value = p.cutConfig.trimEndMs || dur;
  $('valTrimStart').textContent = formatTime(p.cutConfig.trimStartMs || 0);
  $('valTrimEnd').textContent = formatTime(p.cutConfig.trimEndMs || dur);

  // Auto-cut silences
  const withoutSil = resolveKeptRanges(dur, { ...p.cutConfig, autoCutSilences: false }, p.speechRanges, p.timelineSegments)
    .reduce((a, r) => a + (r.endMs - r.startMs), 0);
  const withSil = resolveKeptRanges(dur, { ...p.cutConfig, autoCutSilences: true }, p.speechRanges, p.timelineSegments)
    .reduce((a, r) => a + (r.endMs - r.startMs), 0);
  const savedSec = Math.max(0, (withoutSil - withSil) / 1000);
  $('chkAutoSilence').checked = Boolean(p.cutConfig.autoCutSilences);
  $('chkAutoSilence').disabled = !(p.speechRanges?.length) || savedSec < 0.4;
  $('lblAutoSilence').textContent = savedSec >= 0.4
    ? `Auto-Cut Silences (removes ~${savedSec.toFixed(1)}s dead air)`
    : 'Auto-Cut Silences (no long pauses detected)';

  // Aspect & Reframe
  document.querySelectorAll('#aspectPills .pill-btn, #quickAspectPills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.aspect === (p.cutConfig.aspectPreset || '9:16'));
  });
  $('rngZoom').value = p.cutConfig.videoZoom || 1.0;
  $('valZoom').textContent = `${(p.cutConfig.videoZoom || 1.0).toFixed(2)}x`;
  $('rngPanX').value = p.cutConfig.videoPanX || 0;
  $('valPanX').textContent = `${Math.round((p.cutConfig.videoPanX || 0) * 100)}%`;
  $('rngPanY').value = p.cutConfig.videoPanY || 0;
  $('valPanY').textContent = `${Math.round((p.cutConfig.videoPanY || 0) * 100)}%`;

  // Applied timed Zoom / Punch-In beat chips
  const zbWrap = $('appliedZoomBeatsWrap');
  if (zbWrap) {
    zbWrap.innerHTML = '';
    for (const zb of p.zoomBeats || []) {
      const chip = document.createElement('span');
      chip.className = 'zoom-chip';
      chip.innerHTML = `⚡ ${formatTime(zb.startMs)}–${formatTime(zb.endMs)} (${Number(zb.scale || 1.12).toFixed(2)}x) <button>Undo</button>`;
      chip.onclick = (e) => {
        if (e.target.tagName === 'BUTTON') return;
        seekToSourceMs(Math.max(0, zb.startMs - 500));
      };
      chip.querySelector('button').onclick = () => {
        pushUndo();
        p.zoomBeats = (p.zoomBeats || []).filter((z) => z.id !== zb.id);
        scheduleProjectSave();
        refreshAllUi();
        showToast('Removed zoom beat');
      };
      zbWrap.appendChild(chip);
    }
  }
}

function renderOverlayControls() {
  const p = appState.project;
  const list = $('overlaysList');
  const insp = $('overlayInspector');
  list.innerHTML = '';
  if (!p || !p.overlays.length) {
    insp.classList.add('hidden');
    return;
  }

  for (const ov of p.overlays) {
    const btn = document.createElement('button');
    btn.className = `pill-btn ${ov.id === appState.selectedOverlayId ? 'active' : ''}`;
    btn.textContent = `${ov.mediaType === 'video' ? '🎬' : '🖼'} ${ov.label}`;
    btn.onclick = () => {
      appState.selectedOverlayId = ov.id;
      seekToSourceMs(ov.startMs);
      renderOverlayControls();
      renderOverlayTrack();
    };
    list.appendChild(btn);
  }

  const sel = p.overlays.find((o) => o.id === appState.selectedOverlayId);
  if (!sel) {
    insp.classList.add('hidden');
    return;
  }
  insp.classList.remove('hidden');
  document.querySelectorAll('#ovCropPills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.ovCrop === (sel.cropMode || 'original'));
  });
  $('rngOvSize').value = sel.widthFraction ?? 0.52;
  $('valOvSize').textContent = `${Math.round((sel.widthFraction ?? 0.52) * 100)}%`;
  $('rngOvCorner').value = sel.cornerRadiusFraction ?? 0.08;
  $('valOvCorner').textContent = `${Math.round((sel.cornerRadiusFraction ?? 0.08) * 100)}%`;
  $('rngOvOpacity').value = sel.opacity ?? 1.0;
  $('valOvOpacity').textContent = `${Math.round((sel.opacity ?? 1.0) * 100)}%`;
}

function placeCutBracketOnNextKeptSegment() {
  const p = appState.project;
  if (!p) return;
  const keptSegs = (p.timelineSegments || []).filter((s) => !s.isDeleted && (s.endMs - s.startMs) >= 600);
  if (!keptSegs.length) {
    appState.cutBracketActive = false;
    return;
  }
  // Pick the largest remaining uncut segment so the user immediately sees a clean amber box for Cut #2, #3...
  const largest = keptSegs.reduce((best, s) => ((s.endMs - s.startMs) > (best.endMs - best.startMs) ? s : best), keptSegs[0]);
  const span = largest.endMs - largest.startMs;
  const selLen = Math.max(400, Math.min(6000, Math.round(span * 0.30)));
  const start = Math.round(largest.startMs + (span - selLen) / 2);
  appState.cutSelStartMs = start;
  appState.cutSelEndMs = Math.min(largest.endMs, start + selLen);
  appState.cutBracketActive = true;
}

function applyMiddleCut(startMs, endMs) {
  const p = appState.project;
  if (!p) return;
  const dur = p.metadata.durationMs;
  const nextSegs = cutRange(p.timelineSegments, startMs, endMs);
  if (nextSegs === p.timelineSegments) {
    showToast('Leave at least a short section remaining in the video!');
    return;
  }
  pushUndo();
  p.timelineSegments = nextSegs;
  // Automatically move the amber bracket onto a fresh uncut section so Cut #2, #3, #4 work immediately!
  placeCutBracketOnNextKeptSegment();
  scheduleProjectSave();
  refreshAllUi();
  // Jump 1.5s before cut & play straight across the joined seam!
  const previewFrom = startMs >= 1500 ? startMs - 1500 : endMs;
  seekToSourceMs(previewFrom);
  mainVideo.play().catch(() => {});
  showToast(`Cut ${formatTime(startMs)}–${formatTime(endMs)} applied! Amber box ready for next cut.`);
}

function refreshAllUi() {
  const p = appState.project;
  const hasProj = Boolean(p);
  $('emptyStage').classList.toggle('hidden', hasProj);
  $('workspaceStage').classList.toggle('hidden', !hasProj);
  $('btnExport').disabled = !hasProj;
  $('btnTranscribe').disabled = !hasProj;
  $('btnRunAi').disabled = !hasProj;
  $('btnAiAnalyze').disabled = !hasProj;
  updateUndoButtons();

  if (!p) {
    $('projectTitle').textContent = 'No clip loaded';
    $('projectMeta').textContent = 'Plug in a camera via USB-C, insert an SD card, or drop a video';
    $('btnExport').textContent = '⬇ Export MP4';
    return;
  }

  $('projectTitle').textContent = p.name;
  const outDur = getOutputDurationMs();
  const outDims = computeOutputDimensions(p.metadata.width, p.metadata.height, p.cutConfig.aspectPreset || '9:16');
  const outTier = formatResolutionTier(outDims.width, outDims.height);
  $('btnExport').textContent = outTier ? `⬇ Export ${outTier} MP4` : '⬇ Export MP4';
  const srcLabel = (p.sourceType === 'dji_pocket_3' || p.sourceType === 'camera_sd') ? 'Camera / SD' : 'Local';
  $('projectMeta').textContent = `Source ${p.metadata.width}×${p.metadata.height} → Export ${outDims.width}×${outDims.height}${outTier ? ` (${outTier})` : ''} • ${formatTime(outDur)} • ${srcLabel}`;

  applyPreviewTransformAndColor();
  drawVideoTrack();
  renderOverlayTrack();
  renderCaptionsList();
  renderAiDirectorPanel();
  renderStyleControls();
  renderCutControls();
  renderOverlayControls();
  drawPlayheadAndCanvas();
  syncLiveOverlays();
}

function switchTab(tabName) {
  appState.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach((el) => el.classList.toggle('active', el.id === `tab-${tabName}`));
  if (tabName === 'cut') {
    appState.cutBracketActive = true;
    drawVideoTrack();
  }
}

// ---- Project Loading, DJI Scan, WhisperX, Gemini & Export ----

async function openProject(projectId, autoTranscribe = false) {
  const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}`);
  if (!resp.ok) return;
  const { project } = await resp.json();
  appState.project = project;
  appState.undoStack = [];
  appState.redoStack = [];
  appState.selectedOverlayId = project.overlays?.[0]?.id || null;

  const dur = Math.max(1000, project.metadata.durationMs);
  appState.cutSelStartMs = Math.round(dur * 0.25);
  appState.cutSelEndMs = Math.round(dur * 0.55);
  appState.cutBracketActive = false;

  $('videoOverlaysLayer').innerHTML = '';
  mainVideo.src = project.videoUrl;
  mainVideo.load();
  refreshAllUi();
  renderProjectsList();

  if (autoTranscribe && (!project.rawWords || !project.rawWords.length)) {
    runTranscription();
  }
}

async function refreshGeminiModels(announce = false) {
  try {
    const data = await fetch('/api/gemini/models').then((r) => r.json());
    const sel = $('geminiModelSelect');
    const prev = sel.value;
    sel.innerHTML = '';
    for (const m of data.models || []) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.id === data.recommended ? `${m.displayName} ★` : m.displayName;
      sel.appendChild(opt);
    }
    const ids = (data.models || []).map((m) => m.id);
    if (prev && ids.includes(prev)) sel.value = prev;
    else if (data.recommended && ids.includes(data.recommended)) sel.value = data.recommended;
    if (announce) {
      showToast(data.source === 'live_api'
        ? `Validated ${ids.length} live Gemini models (recommended: ${data.recommended})`
        : 'Add your Gemini API key to validate live models on your account.');
    }
  } catch {
    // keep default options
  }
}

async function refreshPostizChannels(quiet = true) {
  try {
    const data = await fetch('/api/postiz/channels').then((r) => r.json());
    appState.postiz.configured = Boolean(data.configured);
    appState.postiz.baseUrl = data.baseUrl || '';
    appState.postiz.channels = Array.isArray(data.channels) ? data.channels : [];
    const btn = $('btnPostizSettings');
    if (btn) {
      if (appState.postiz.configured) {
        btn.textContent = `🟢 Postiz (${appState.postiz.channels.length})`;
      } else {
        btn.textContent = '🚀 Postiz (Optional)';
      }
    }
    if (!quiet && data.error) showToast(`Postiz: ${data.error}`);
    renderExportPostizForm();
  } catch {
    // ignore transient offline error
  }
}

function canonicalProviderKey(provider) {
  const p = String(provider || '').toLowerCase();
  if (p.startsWith('instagram')) return 'instagram';
  if (p.startsWith('tiktok')) return 'tiktok';
  if (p.startsWith('linkedin')) return 'linkedin';
  return p;
}

function initPostizDraftCopies(fallbackPostCopy = null, fallbackName = null) {
  const p = appState.project;
  const pc = p?.aiDirector?.postCopy || fallbackPostCopy || {};
  const plat = pc.platforms || {};
  const fallbackTitle = (pc.title || p?.name || fallbackName || 'New Short').trim();
  const fallbackBody = [pc.description || '', (pc.hashtags || []).join(' ')].filter(Boolean).join('\n\n').trim();
  const fallbackTags = Array.isArray(pc.hashtags) ? pc.hashtags : [];

  const buildFor = (key) => {
    const sp = plat[key];
    if (!sp) return { title: fallbackTitle, content: fallbackBody || fallbackTitle, tags: fallbackTags };
    const tags = Array.isArray(sp.hashtags) && sp.hashtags.length ? sp.hashtags : fallbackTags;
    const text = (sp.caption || sp.description || pc.description || '').trim();
    const content = [text, tags.join(' ')].filter(Boolean).join('\n\n').trim() || fallbackBody;
    return {
      title: (sp.title || fallbackTitle).trim(),
      content,
      tags,
    };
  };

  appState.postizDraftCopies = {
    youtube: buildFor('youtube'),
    instagram: buildFor('instagram'),
    facebook: buildFor('facebook'),
    tiktok: buildFor('tiktok'),
    default: { title: fallbackTitle, content: fallbackBody || fallbackTitle, tags: fallbackTags },
  };
}

function getPlatformCopyForChannel(provider) {
  const key = canonicalProviderKey(provider);
  return appState.postizDraftCopies[key] || appState.postizDraftCopies.default || {
    title: appState.project?.name || 'New Short',
    content: appState.project?.name || 'New Short',
    tags: [],
  };
}

function renderPostizCopyEditorTabs() {
  const tabsHost = $('postizCopyTabs');
  const titleEl = $('inputPostizTitle');
  const capEl = $('inputPostizCaption');
  if (!tabsHost || !titleEl || !capEl) return;

  const checkedProviders = [...new Set(
    [...document.querySelectorAll('#postizChannelsList input[type="checkbox"]:checked')]
      .map((cb) => canonicalProviderKey(cb.dataset.provider)),
  )];
  const keys = checkedProviders.length ? checkedProviders : ['youtube', 'instagram', 'facebook', 'tiktok'];
  if (!keys.includes(appState.activePostizCopyKey)) {
    appState.activePostizCopyKey = keys[0];
  }

  const labels = { youtube: '▶ YT', instagram: '📸 IG', facebook: '📘 FB', tiktok: '🎵 TikTok', x: '𝕏 X', linkedin: '💼 LI' };
  tabsHost.innerHTML = keys.map((k) => (
    `<button type="button" class="copy-tab-btn ${k === appState.activePostizCopyKey ? 'active' : ''}" data-pz-copy="${k}">${labels[k] || k}</button>`
  )).join('');

  tabsHost.querySelectorAll('[data-pz-copy]').forEach((b) => {
    b.onclick = () => {
      appState.activePostizCopyKey = b.dataset.pzCopy;
      renderPostizCopyEditorTabs();
    };
  });

  const active = appState.postizDraftCopies[appState.activePostizCopyKey] || appState.postizDraftCopies.default || { title: '', content: '' };
  const isIg = appState.activePostizCopyKey === 'instagram';
  titleEl.classList.toggle('hidden', isIg);
  titleEl.value = active.title || '';
  capEl.value = active.content || '';
}

function syncSendPostizButtonVisibility() {
  const sendBtn = $('btnSendPostiz');
  if (!sendBtn) return;
  const optedIn = Boolean($('chkPublishPostiz')?.checked);
  const canSend = optedIn && appState.postiz.configured && (appState.postiz.channels || []).length > 0;
  sendBtn.classList.toggle('hidden', !canSend);
}

function updatePostizIgTranscodeNote() {
  const note = $('postizIgNote');
  if (!note) return;
  const dims = appState.lastExportDims;
  const igChecked = [...document.querySelectorAll('#postizChannelsList input[type="checkbox"]:checked')]
    .some((cb) => String(cb.dataset.provider || '').startsWith('instagram'));
  if (igChecked && dims && dims.width > 1920) {
    note.textContent = `⚡ Auto-quality match: Full ${dims.width}×${dims.height} 4K master goes to YouTube/FB/TikTok, and a crisp 1080p (18 Mbps) copy is auto-generated for Instagram's API cap.`;
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
}

function renderExportPostizForm() {
  const notCfg = $('postizNotConfiguredMsg');
  const ready = $('postizReadyFields');
  const list = $('postizChannelsList');
  if (!notCfg || !ready || !list) return;

  if (!appState.postiz.configured) {
    notCfg.classList.remove('hidden');
    ready.classList.add('hidden');
    ready.style.display = 'none';
    syncSendPostizButtonVisibility();
    return;
  }
  notCfg.classList.add('hidden');
  ready.classList.remove('hidden');
  ready.style.display = 'flex';

  const channels = appState.postiz.channels || [];
  list.innerHTML = '';
  if (!channels.length) {
    list.innerHTML = '<p class="muted-small">No active channels found in Postiz yet. Connect channels in Postiz and click Refresh.</p>';
  } else {
    const providerIcons = { youtube: '▶ YouTube', instagram: '📸 Instagram', 'instagram-standalone': '📸 Instagram', facebook: '📘 Facebook', tiktok: '🎵 TikTok', 'tiktok-business': '🎵 TikTok', x: '𝕏 X', linkedin: '💼 LinkedIn' };
    for (const ch of channels) {
      const row = document.createElement('label');
      row.className = 'postiz-channel-row checked';
      const badge = providerIcons[ch.provider] || ch.provider;
      row.innerHTML = `
        <span style="display:flex;align-items:center;gap:6px;min-width:0">
          <input type="checkbox" checked data-ch-id="${escapeHtml(ch.id)}" data-provider="${escapeHtml(ch.provider)}" data-ch-name="${escapeHtml(ch.name)}" />
          <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis"><strong>${escapeHtml(badge)}</strong> <span class="muted-small">${escapeHtml(ch.name)}</span></span>
        </span>
      `;
      const cb = row.querySelector('input');
      cb.onchange = () => {
        row.classList.toggle('checked', cb.checked);
        renderPostizCopyEditorTabs();
        updatePostizIgTranscodeNote();
      };
      list.appendChild(row);
    }
  }
  renderPostizCopyEditorTabs();
  updatePostizIgTranscodeNote();
  syncSendPostizButtonVisibility();
}

async function refreshLatestExportShortcut() {
  try {
    const data = await fetch('/api/exports/latest').then((r) => r.json());
    const btn = $('btnPublishLatest');
    if (!btn) return;
    if (data?.latest?.path) {
      appState.latestDiskExport = data.latest;
      btn.classList.remove('hidden');
    } else {
      appState.latestDiskExport = null;
      btn.classList.add('hidden');
    }
  } catch {}
}

async function openPublishModalForExistingExport(exp) {
  if (!exp?.path) return;
  appState.lastExportPath = exp.path;
  appState.lastExportDims = { width: exp.width || 1080, height: exp.height || 1920 };
  const mb = ((exp.sizeBytes || 0) / (1024 * 1024)).toFixed(1);
  const tier = formatResolutionTier(exp.width, exp.height);

  $('modalExport').classList.remove('hidden');
  $('exportModalTitle').textContent = 'Ready to Publish Export';
  $('exportModalMsg').textContent = `${exp.filename} (${exp.width}×${exp.height}${tier ? ` ${tier}` : ''} • ${mb} MB)`;
  $('exportProgressFill').style.width = '100%';
  $('exportModalActions').classList.remove('hidden');
  $('linkDownloadExport').href = exp.url;
  $('btnRevealExport').onclick = () => {
    fetch('/api/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: exp.path }),
    });
  };

  initPostizDraftCopies(exp.postCopy || null, exp.projectName || null);
  $('btnSendPostiz').disabled = false;
  $('btnSendPostiz').textContent = '🚀 Send to Postiz';
  $('postizUploadProgress').classList.add('hidden');
  $('postizPublishStatus').textContent = '';
  $('linkOpenPostizDash').classList.add('hidden');
  $('exportPostizWrap').classList.remove('hidden');
  $('chkPublishPostiz').checked = true;
  $('postizPublishForm').classList.remove('hidden');
  await refreshPostizChannels(false);
  syncSendPostizButtonVisibility();
}

function getDesiredShowCaptions() {
  if (appState.project) {
    return appState.project.style?.showCaptions !== false;
  }
  const saved = localStorage.getItem('cutrig_default_show_captions');
  return saved === null ? true : saved === 'true';
}

function syncCaptionsToggleUi() {
  const on = getDesiredShowCaptions();
  const topBtn = $('btnCaptionsToggle');
  const chk = $('chkShowCaptions');
  if (chk) chk.checked = on;
  if (topBtn) {
    topBtn.textContent = on ? '💬 Caption Overlay: ON' : '💬 Caption Overlay: OFF';
    topBtn.style.borderColor = on ? 'var(--purple-bright)' : '';
    topBtn.style.color = on ? 'var(--purple-bright)' : '';
    topBtn.style.opacity = on ? '1' : '0.72';
  }
}

function setShowCaptionsState(nextOn) {
  const val = Boolean(nextOn);
  localStorage.setItem('cutrig_default_show_captions', String(val));
  if (appState.project) {
    pushUndo();
    appState.project.style.showCaptions = val;
    scheduleProjectSave();
    drawPlayheadAndCanvas();
  }
  syncCaptionsToggleUi();
  showToast(val
    ? 'Caption overlay ON (shown in preview & burned on export).'
    : 'Caption overlay OFF (video stays clean; audio still transcribes for AI Director & .SRT).');
}

function isAutoTranscribeOnImportEnabled() {
  return true;
}

const LOCAL_WHISPER_MODELS = [
  { value: 'large-v3', label: 'Local WhisperX large-v3 (Best)' },
  { value: 'small.en', label: 'Local WhisperX small.en (Fast)' },
  { value: 'base.en', label: 'Local WhisperX base.en (Fastest)' },
];

const COLAB_WHISPER_MODELS = [
  { value: 'large-v3-turbo', label: 'Colab GPU large-v3-turbo (Fastest • Recommended)' },
  { value: 'large-v3', label: 'Colab GPU large-v3 (Highest Accuracy)' },
  { value: 'small.en', label: 'Colab GPU small.en (Quick)' },
];

function syncTxEngineUi(val) {
  const txEngSel = $('txEngineSelect');
  const modelSel = $('whisperModelSelect');
  const topBtn = $('btnColabToggle');
  const txBtn = $('btnTranscribe');
  const checkBtn = $('btnCheckColab');
  const hint = $('colabStatusHint');
  const effective = val || txEngSel?.value || localStorage.getItem('cutrig_tx_engine') || 'local';
  const isColab = effective.startsWith('colab:');
  const gpu = isColab ? (effective.split(':')[1] || 'T4') : '';

  if (txEngSel && [...txEngSel.options].some((o) => o.value === effective)) {
    txEngSel.value = effective;
  }

  // Swap model options cleanly so Local never shows Colab models and Colab never shows Local WhisperX
  if (modelSel) {
    const targetList = isColab ? COLAB_WHISPER_MODELS : LOCAL_WHISPER_MODELS;
    const prevMode = modelSel.dataset.engineMode;
    const nextMode = isColab ? 'colab' : 'local';
    if (prevMode !== nextMode) {
      modelSel.dataset.engineMode = nextMode;
      const savedModel = localStorage.getItem(`cutrig_tx_model_${nextMode}`);
      modelSel.innerHTML = '';
      for (const opt of targetList) {
        const el = document.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        modelSel.appendChild(el);
      }
      if (savedModel && targetList.some((m) => m.value === savedModel)) {
        modelSel.value = savedModel;
      }
    }
  }

  if (txBtn) {
    txBtn.textContent = isColab ? `⚡ Caption (${gpu})` : 'Auto-Caption';
  }
  if (checkBtn) {
    checkBtn.classList.toggle('hidden', !isColab);
  }
  if (hint) {
    if (isColab) {
      hint.textContent = appState.colabInstalled
        ? `Colab ${gpu} GPU active — extracts tiny 16 kHz MP3 locally, runs faster-whisper on NVIDIA CUDA, and auto-stops the VM.`
        : 'Colab CLI not installed yet. Install with: uv tool install google-colab-cli';
    } else {
      hint.textContent = 'Running 100% locally on Mac CPU (WhisperX — no audio leaves your machine).';
    }
  }
  if (topBtn) {
    topBtn.classList.toggle('hidden', !appState.colabInstalled);
    topBtn.textContent = isColab ? `⚡ Captions: Colab ${gpu}` : '💻 Captions: Local CPU';
    topBtn.style.borderColor = isColab ? 'var(--purple-bright)' : '';
    topBtn.style.color = isColab ? 'var(--purple-bright)' : '';
  }
}

async function refreshHealthAndProjects() {
  const [hRes, pRes] = await Promise.all([
    fetch('/api/health').then((r) => r.json()).catch(() => ({})),
    fetch('/api/projects').then((r) => r.json()).catch(() => ({ projects: [] })),
  ]);
  const clis = hRes.detectedClis || {};
  const availableNames = [
    clis.antigravity && 'agy',
    clis.claude && 'claude',
    clis.codex && 'codex',
    clis.opencode && 'opencode',
  ].filter(Boolean);
  if (availableNames.length) {
    $('btnGeminiKey').textContent = `🟢 CLI: ${availableNames.join(' / ')}`;
  } else if (hRes.geminiConfigured) {
    $('btnGeminiKey').textContent = '🟢 Gemini API Key';
  } else {
    $('btnGeminiKey').textContent = '🔑 AI Settings';
  }
  const sel = $('aiProviderSelect');
  if (sel && !appState._cliInitialized) {
    appState._cliInitialized = true;
    const savedCustom = localStorage.getItem('cutrig_custom_cli_cmd') || localStorage.getItem('shortcap_custom_cli_cmd');
    if (savedCustom && $('inputCustomCliCmd')) $('inputCustomCliCmd').value = savedCustom;
    const savedOcModel = localStorage.getItem('cutrig_opencode_model') || localStorage.getItem('shortcap_opencode_model');
    if (savedOcModel && $('inputOpencodeModel')) $('inputOpencodeModel').value = savedOcModel;
    if (clis.antigravity) sel.value = 'antigravity';
    else if (clis.claude) sel.value = 'claude';
    else if (clis.codex) sel.value = 'codex';
    else if (clis.opencode) sel.value = 'opencode';
    else if (hRes.geminiConfigured) sel.value = 'gemini_api';
    sel.dispatchEvent(new Event('change'));
  }
  const colabInfo = hRes.colab || {};
  appState.colabInstalled = Boolean(colabInfo.installed);
  const txEngSel = $('txEngineSelect');
  if (txEngSel && !appState._txEngineInitialized) {
    appState._txEngineInitialized = true;
    const savedTxEng = localStorage.getItem('cutrig_tx_engine') || 'local';
    if (savedTxEng.startsWith('colab:') && !colabInfo.installed) {
      txEngSel.value = 'local';
    } else if ([...txEngSel.options].some((o) => o.value === savedTxEng)) {
      txEngSel.value = savedTxEng;
    }
  }
  syncTxEngineUi();
  syncCaptionsToggleUi();
  if ($('chkAutoTranscribeImport')) {
    $('chkAutoTranscribeImport').checked = isAutoTranscribeOnImportEnabled();
  }
  appState.projects = pRes.projects || [];
  renderProjectsList();
  if (hRes.geminiConfigured) refreshGeminiModels(false);
  refreshPostizChannels(true);
  refreshLatestExportShortcut();
}

function renderProjectsList() {
  const list = $('projectsList');
  $('projectCount').textContent = String(appState.projects.length);
  list.innerHTML = '';
  if (!appState.projects.length) {
    list.innerHTML = '<p class="muted-small">Imported clips will appear here.</p>';
    return;
  }
  for (const proj of appState.projects) {
    const el = document.createElement('div');
    el.className = `clip-item ${appState.project?.id === proj.id ? 'active' : ''}`;
    el.innerHTML = `
      <img class="clip-thumb" src="${escapeHtml(proj.thumbUrl || '')}" onerror="this.style.visibility='hidden'" />
      <div class="clip-info">
        <div class="clip-name">${escapeHtml(proj.name)}</div>
        <div class="clip-sub">${formatTime(proj.durationMs)} • ${proj.wordCount ? `${proj.wordCount} words` : 'Not captioned'}</div>
      </div>
    `;
    el.onclick = () => openProject(proj.id, false);
    list.appendChild(el);
  }
}

async function scanDji(force = false) {
  if (!appState.activeImports) appState.activeImports = new Set();
  // Don't hammer the SD card or wipe active import buttons while copying a large clip
  if (!force && appState.activeImports.size > 0) return;
  try {
    const data = await fetch('/api/dji/scan').then((r) => r.json());
    const dot = $('djiDot');
    const status = $('djiStatus');
    const list = $('djiClipsList');
    const ejectBtn = $('btnEjectDji');

    if (data.permissionWarning) {
      appState._lastScanSig = '';
      list.innerHTML = '';
      dot.classList.remove('connected');
      if (ejectBtn) ejectBtn.classList.add('hidden');
      status.textContent = data.permissionWarning;
      return;
    }

    if (!data.connected || !data.volumes?.length) {
      appState._lastScanSig = '';
      list.innerHTML = '';
      dot.classList.remove('connected');
      if (ejectBtn) ejectBtn.classList.add('hidden');
      status.textContent = 'Plug in a camera via USB-C or insert an SD card to see clips automatically.';
      return;
    }

    dot.classList.add('connected');
    if (ejectBtn) ejectBtn.classList.remove('hidden');
    status.textContent = `Connected: ${data.volumes.map((v) => v.name).join(', ')} (${data.clips.length} recent clips)`;

    const sig = JSON.stringify((data.clips || []).map((c) => [c.fullPath, c.sizeBytes, c.mtimeMs]));
    if (!force && sig === appState._lastScanSig && list.children.length > 0) {
      return;
    }
    appState._lastScanSig = sig;
    list.innerHTML = '';

    for (const clip of data.clips) {
      const el = document.createElement('div');
      el.className = 'clip-item';
      const mb = (clip.sizeBytes / (1024 * 1024)).toFixed(0);
      const sizeLabel = clip.sizeBytes >= 1024 ** 3
        ? `${(clip.sizeBytes / (1024 ** 3)).toFixed(1)} GB`
        : `${mb} MB`;
      const resTag = clip.width >= 3800 || clip.height >= 3800 ? ' • 4K' : '';
      const isBusy = appState.activeImports.has(clip.fullPath);
      el.innerHTML = `
        <img class="clip-thumb" src="${escapeHtml(clip.thumbUrl || '')}" onerror="this.style.visibility='hidden'" />
        <div class="clip-info">
          <div class="clip-name">${escapeHtml(clip.name)}</div>
          <div class="clip-sub">${formatTime(clip.durationMs)} • ${sizeLabel}${resTag}${clip.is10Bit ? ' • 10-bit' : ''}</div>
        </div>
        <button class="mini-btn" ${isBusy ? 'disabled' : ''}>${isBusy ? 'Copying...' : 'Import'}</button>
      `;
      const btn = el.querySelector('button');
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (appState.activeImports.has(clip.fullPath)) return;
        appState.activeImports.add(clip.fullPath);
        btn.disabled = true;
        btn.textContent = 'Copying...';
        const pWrap = $('djiImportProgressWrap');
        const pLabel = $('djiImportProgressLabel');
        const pFill = $('djiImportProgressFill');
        if (pWrap) pWrap.classList.remove('hidden');
        if (pLabel) pLabel.textContent = `Importing ${clip.name} (${sizeLabel})...`;
        if (pFill) pFill.style.width = '4%';
        showToast(`Importing ${clip.name} (${sizeLabel}) from ${clip.volume}...`);

        try {
          const preShowCaptions = localStorage.getItem('cutrig_default_show_captions');
          const res = await fetch('/api/dji/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              fullPath: clip.fullPath,
              ...(preShowCaptions !== null ? { showCaptions: preShowCaptions === 'true' } : {}),
            }),
          });
          const out = await res.json();
          if (!res.ok || (!out.job && !out.project)) {
            throw new Error(out.error || 'Import failed');
          }

          let importedProject = out.project || null;
          if (out.job) {
            const jobId = out.job.id;
            importedProject = await new Promise((resolve, reject) => {
              const poll = setInterval(async () => {
                try {
                  const jRes = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`).then((r) => r.json());
                  const j = jRes.job;
                  if (!j) return;
                  const pct = Math.max(2, Math.round((j.progress || 0) * 100));
                  const copiedGb = ((j.copiedBytes || 0) / (1024 ** 3)).toFixed(2);
                  const totalGb = ((j.totalBytes || 0) / (1024 ** 3)).toFixed(2);
                  const sizeDetail = j.totalBytes >= 1024 ** 3 ? ` (${copiedGb}/${totalGb} GB)` : '';
                  const stageTxt = j.stage === 'importing_remux_aac'
                    ? 'Copying + AAC audio fix'
                    : j.stage === 'creating_project'
                      ? 'Building project'
                      : 'Copying';
                  btn.textContent = `${pct}%`;
                  if (pLabel) pLabel.textContent = `${clip.name}: ${stageTxt} ${pct}%${sizeDetail}`;
                  if (pFill) pFill.style.width = `${pct}%`;
                  if (j.status === 'done') {
                    clearInterval(poll);
                    resolve(j.project);
                  } else if (j.status === 'error') {
                    clearInterval(poll);
                    reject(new Error(j.error || 'Import failed'));
                  }
                } catch (pollErr) {
                  clearInterval(poll);
                  reject(pollErr);
                }
              }, 500);
            });
          }

          if (importedProject) {
            await refreshHealthAndProjects();
            await openProject(importedProject.id, true);
            const ovNote = importedProject.style?.showCaptions === false ? ' (caption overlay OFF)' : '';
            showToast(`Imported ${clip.name}! Transcribing audio for AI Director${ovNote}...`);
          }
        } catch (err) {
          showToast(err.message || 'Import failed');
        } finally {
          appState.activeImports.delete(clip.fullPath);
          btn.disabled = false;
          btn.textContent = 'Import';
          if (pWrap && appState.activeImports.size === 0) pWrap.classList.add('hidden');
        }
      };
      list.appendChild(el);
    }
  } catch {
    // ignore transient poll error
  }
}

async function uploadLocalVideo(file) {
  showToast(`Importing ${file.name}...`);
  const preShowCaptions = localStorage.getItem('cutrig_default_show_captions');
  const headers = { 'X-Filename': encodeURIComponent(file.name) };
  if (preShowCaptions !== null) headers['X-Show-Captions'] = preShowCaptions;
  const resp = await fetch('/api/upload/video', {
    method: 'POST',
    headers,
    body: file,
  });
  const data = await resp.json();
  if (!resp.ok || !data.project) {
    showToast(data.error || 'Upload failed');
    return;
  }
  await refreshHealthAndProjects();
  await openProject(data.project.id, true);
  const ovNote = data.project.style?.showCaptions === false ? ' (caption overlay OFF)' : '';
  showToast(`Imported! Transcribing audio for AI Director${ovNote}...`);
}

async function uploadOverlayFile(file) {
  const p = appState.project;
  if (!p) return;
  showToast(`Adding overlay ${file.name}...`);
  const resp = await fetch('/api/upload/overlay', {
    method: 'POST',
    headers: { 'X-Filename': encodeURIComponent(file.name) },
    body: file,
  });
  const meta = await resp.json();
  if (!resp.ok) {
    showToast(meta.error || 'Overlay upload failed');
    return;
  }
  pushUndo();
  const dur = p.metadata.durationMs;
  const startMs = Math.max(0, Math.min(dur - 500, Math.round(appState.sourcePosMs)));
  const len = meta.mediaType === 'video' ? Math.max(1500, Math.min(6000, meta.durationMs || 4000)) : 3000;
  const ov = {
    id: `ov_${Date.now().toString(36)}`,
    label: `${meta.mediaType === 'video' ? 'Video' : 'Photo'} ${p.overlays.length + 1}`,
    mediaType: meta.mediaType,
    url: meta.url,
    filePath: meta.filePath,
    width: meta.width,
    height: meta.height,
    sourceDurationMs: meta.durationMs || 0,
    startMs,
    endMs: Math.min(dur, startMs + len),
    centerX: 0.5,
    centerY: 0.28,
    widthFraction: 0.52,
    cropMode: 'original',
    cornerRadiusFraction: 0.08,
    opacity: 1.0,
  };
  p.overlays.push(ov);
  appState.selectedOverlayId = ov.id;
  scheduleProjectSave();
  refreshAllUi();
  showToast(`Added ${ov.label}! Drag on timeline or preview to place.`);
}

async function checkColabConnection() {
  const btn = $('btnCheckColab');
  const hint = $('colabStatusHint');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Checking...';
  }
  try {
    const res = await fetch('/api/colab/check', { method: 'POST' }).then((r) => r.json());
    if (hint) {
      hint.textContent = res.authenticated
        ? `✓ ${res.message}`
        : `⚠ ${res.message}`;
    }
    showToast(res.authenticated ? 'Colab CLI ready for GPU bursts!' : res.message);
  } catch (err) {
    if (hint) hint.textContent = `⚠ Colab check failed: ${err.message}`;
    showToast(`Colab check failed: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Test Colab';
    }
  }
}

async function runTranscription() {
  const p = appState.project;
  if (!p) return;
  const wrap = $('txProgressWrap');
  const engVal = $('txEngineSelect')?.value || 'local';
  const isColab = engVal.startsWith('colab:');
  const engine = isColab ? 'colab' : 'local';
  const gpu = isColab ? engVal.split(':')[1] || 'T4' : 'T4';
  localStorage.setItem('cutrig_tx_engine', engVal);

  wrap.classList.remove('hidden');
  $('txProgressLabel').textContent = isColab
    ? `Extracting audio locally for Colab ${gpu} GPU...`
    : 'Running local WhisperX...';
  $('txProgressFill').style.width = '10%';
  $('btnTranscribe').disabled = true;

  const model = $('whisperModelSelect').value;
  const resp = await fetch(`/api/projects/${encodeURIComponent(p.id)}/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, engine, gpu }),
  });
  const { job, error } = await resp.json();
  if (error || !job) {
    wrap.classList.add('hidden');
    $('btnTranscribe').disabled = false;
    showToast(error || 'Could not start WhisperX');
    return;
  }

  const txStartedAt = Date.now();
  return new Promise((resolve) => {
    const poll = setInterval(async () => {
      try {
        const jRes = await fetch(`/api/jobs/${encodeURIComponent(job.id)}`).then((r) => r.json());
        const j = jRes.job;
        if (!j) return;
        const elapsedSec = Math.round((Date.now() - txStartedAt) / 1000);
        const pct = Math.max(8, Math.round((j.progress || 0) * 100));
        const prefix = j.engine === 'colab' ? `Colab ${j.gpu || 'T4'}` : 'WhisperX';
        const stageNice = String(j.stage || '').replace(/^colab_/, '').replace(/_/g, ' ');
        $('txProgressLabel').textContent = `${prefix}: ${stageNice} (${pct}%) • ${elapsedSec}s`;
        $('txProgressFill').style.width = `${pct}%`;
        if ($('projectMeta')) {
          $('projectMeta').textContent = `⏳ ${prefix}: ${stageNice} (${pct}%) • ${elapsedSec}s`;
        }
        if ($('aiProgressStage') && !$('aiProgressWrap').classList.contains('hidden')) {
          $('aiProgressStage').textContent = `Transcribing audio (${prefix}: ${stageNice})...`;
          $('aiProgressFill').style.width = `${Math.max(8, Math.round(pct * 0.5))}%`;
          $('aiProgressElapsed').textContent = `${elapsedSec}s`;
        }

        if (j.status === 'done') {
          clearInterval(poll);
          wrap.classList.add('hidden');
          $('btnTranscribe').disabled = false;
          const fresh = await fetch(`/api/projects/${encodeURIComponent(p.id)}`).then((r) => r.json());
          if (fresh.project) {
            appState.project.rawWords = fresh.project.rawWords;
            appState.project.cues = fresh.project.cues;
            appState.project.speechRanges = fresh.project.speechRanges;
            refreshAllUi();
            refreshHealthAndProjects();
            const via = j.engine === 'colab' ? ` via Colab ${j.gpuName || j.gpu || 'GPU'}` : '';
            const capNote = appState.project.style?.showCaptions === false ? ' • captions hidden on video' : '';
            showToast(`Transcript ready (${fresh.project.rawWords.length} words${via} in ${elapsedSec}s${capNote})!`);
          }
          resolve(true);
        } else if (j.status === 'error') {
          clearInterval(poll);
          wrap.classList.add('hidden');
          $('btnTranscribe').disabled = false;
          refreshAllUi();
          showToast(`${prefix} error: ${j.error}`);
          resolve(false);
        }
      } catch (err) {
        clearInterval(poll);
        wrap.classList.add('hidden');
        $('btnTranscribe').disabled = false;
        showToast(`Transcription poll failed: ${err.message}`);
        resolve(false);
      }
    }, 600);
  });
}

async function runAiDirector() {
  let p = appState.project;
  if (!p) return;
  switchTab('ai');
  // AI Director needs a word transcript to find cuts/hooks/zooms. If you imported with
  // Captions OFF, automatically transcribe audio first (while keeping burned captions OFF!).
  if (!(p.rawWords && p.rawWords.length)) {
    const progWrap = $('aiProgressWrap');
    const progStage = $('aiProgressStage');
    const progFill = $('aiProgressFill');
    const progDetail = $('aiProgressDetail');
    $('btnAiAnalyze').disabled = true;
    $('btnRunAi').disabled = true;
    progWrap.classList.remove('hidden');
    progStage.textContent = 'No transcript yet — transcribing audio first...';
    progFill.style.width = '8%';
    progDetail.textContent = p.style?.showCaptions === false
      ? 'Burned-in captions stay OFF on video; transcript is used only by AI Director'
      : 'Transcribing audio for AI Director';
    const ok = await runTranscription();
    p = appState.project;
    if (!ok || !(p?.rawWords?.length)) {
      progWrap.classList.add('hidden');
      refreshAllUi();
      return;
    }
  }
  const provider = $('aiProviderSelect').value || 'antigravity';
  const effort = $('agyEffortSelect').value || 'low';
  const opencodeModel = ($('inputOpencodeModel')?.value || '').trim();
  const customCliCmd = ($('inputCustomCliCmd')?.value || '').trim();
  const selectedModel = $('geminiModelSelect').value || 'gemini-3.8-flash';
  if (customCliCmd) localStorage.setItem('cutrig_custom_cli_cmd', customCliCmd);
  if (opencodeModel) localStorage.setItem('cutrig_opencode_model', opencodeModel);
  const providerLabels = {
    antigravity: `Antigravity CLI (${effort})`,
    claude: 'Claude Code CLI',
    codex: 'Codex CLI',
    opencode: opencodeModel ? `OpenCode (${opencodeModel})` : 'OpenCode CLI',
    custom_cli: `Custom CLI (${customCliCmd.split(/\s+/)[0] || 'stdin'})`,
    gemini_api: `Gemini API (${selectedModel})`,
  };
  const activeLabel = providerLabels[provider] || provider;

  const btnAnalyze = $('btnAiAnalyze');
  const btnTopAi = $('btnRunAi');
  const progWrap = $('aiProgressWrap');
  const progStage = $('aiProgressStage');
  const progElapsed = $('aiProgressElapsed');
  const progFill = $('aiProgressFill');
  const progDetail = $('aiProgressDetail');

  btnAnalyze.disabled = true;
  btnTopAi.disabled = true;
  btnAnalyze.textContent = `⏳ Directing via ${activeLabel}...`;
  btnTopAi.textContent = '⏳ Directing...';
  progWrap.classList.remove('hidden');
  progFill.style.width = '10%';
  progElapsed.textContent = '0.0s';
  progStage.textContent = 'Loading short-form skills...';
  progDetail.textContent = `${activeLabel} • ${(p.rawWords || []).length} words`;
  $('aiStatusText').textContent = '';

  const stages = [
    { atSec: 0.0, pct: 14, label: 'Loading active short-form skills...' },
    { atSec: 1.4, pct: 34, label: 'Scanning transcript for false starts & pacing...' },
    { atSec: 4.0, pct: 58, label: 'Drafting 3 anti-slop hooks & punch-in zoom beats...' },
    { atSec: 7.5, pct: 76, label: 'Selecting purple/gold punch words & B-roll...' },
    { atSec: 12.0, pct: 88, label: 'Polishing per-platform post copy...' },
  ];

  const startedAt = performance.now();
  const progressTimer = setInterval(() => {
    const elapsedSec = (performance.now() - startedAt) / 1000;
    progElapsed.textContent = `${elapsedSec.toFixed(1)}s`;
    btnTopAi.textContent = `⏳ Directing (${Math.floor(elapsedSec)}s)`;
    let activeStage = stages[0];
    for (const st of stages) {
      if (elapsedSec >= st.atSec) activeStage = st;
    }
    const creep = Math.min(94, activeStage.pct + Math.min(6, (elapsedSec - activeStage.atSec) * 0.8));
    progStage.textContent = activeStage.label;
    progFill.style.width = `${Math.round(creep)}%`;
  }, 150);

  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(p.id)}/ai-director`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, effort, opencodeModel, customCliCmd, model: selectedModel }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'AI Director analysis failed');
    clearInterval(progressTimer);
    progFill.style.width = '100%';
    progStage.textContent = 'Analysis complete!';

    p.aiDirector = data.aiDirector;
    const totalSec = data.aiDirector.durationSeconds || ((performance.now() - startedAt) / 1000);
    $('aiStatusText').textContent = `✓ Ready via ${data.aiDirector.model} in ${totalSec.toFixed(1)}s. Review & apply below:`;
    renderAiDirectorPanel();
    showToast(`AI Director finished in ${totalSec.toFixed(1)}s!`);
    setTimeout(() => progWrap.classList.add('hidden'), 550);
  } catch (err) {
    clearInterval(progressTimer);
    progWrap.classList.add('hidden');
    $('aiStatusText').textContent = `Error: ${err.message}`;
    showToast(err.message);
  } finally {
    clearInterval(progressTimer);
    btnAnalyze.disabled = false;
    btnTopAi.disabled = false;
    btnAnalyze.textContent = '✨ Direct Clip with AI';
    btnTopAi.textContent = '✨ AI Director';
  }
}

async function runExport() {
  const p = appState.project;
  if (!p) return;
  mainVideo.pause();

  const modal = $('modalExport');
  modal.classList.remove('hidden');
  $('exportModalTitle').textContent = 'Exporting Short...';
  $('exportModalMsg').textContent = 'Rendering pixel-identical caption plates...';
  $('exportProgressFill').style.width = '18%';
  $('exportModalActions').classList.add('hidden');
  $('exportPostizWrap').classList.add('hidden');
  $('chkPublishPostiz').checked = false;
  $('postizPublishForm').classList.add('hidden');
  $('postizUploadProgress').classList.add('hidden');
  $('postizPublishStatus').textContent = '';
  $('linkOpenPostizDash').classList.add('hidden');
  $('btnSendPostiz').classList.add('hidden');
  appState.lastExportPath = null;

  const keptRanges = getKeptRanges();
  const remappedCues = getRemappedCues();
  const remappedOverlays = getRemappedOverlays();
  const remappedZoomBeats = getRemappedZoomBeats();
  const totalDurMs = getOutputDurationMs();

  const { width: outW, height: outH } = computeOutputDimensions(
    p.metadata.width,
    p.metadata.height,
    p.cutConfig.aspectPreset || '9:16',
  );
  const outTier = formatResolutionTier(outW, outH);

  // Render crisp transparent PNG caption plates offscreen in browser at exact matched output resolution
  const captionFrames = renderExportCaptionPlates(remappedCues, p.style, totalDurMs, outW, outH);
  $('exportModalMsg').textContent = `Encoding native ${outW}×${outH}${outTier ? ` (${outTier})` : ''} MP4 via Apple Silicon VideoToolbox (${captionFrames.length} caption plates)...`;
  $('exportProgressFill').style.width = '45%';

  const resp = await fetch(`/api/projects/${encodeURIComponent(p.id)}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cutConfig: p.cutConfig,
      keptRanges,
      remappedCues,
      remappedOverlays,
      remappedZoomBeats,
      captionFrames,
    }),
  });
  const { job, error } = await resp.json();
  if (error || !job) {
    $('exportModalTitle').textContent = 'Export Failed';
    $('exportModalMsg').textContent = error || 'Unknown error';
    $('exportModalActions').classList.remove('hidden');
    return;
  }

  const poll = setInterval(async () => {
    const jRes = await fetch(`/api/jobs/${encodeURIComponent(job.id)}`).then((r) => r.json());
    const j = jRes.job;
    if (!j) return;
    $('exportProgressFill').style.width = `${Math.max(45, Math.round((j.progress || 0.5) * 100))}%`;
    if (j.status === 'done') {
      clearInterval(poll);
      appState.lastExportPath = j.outputPath;
      appState.lastExportDims = { width: outW, height: outH };
      $('exportModalTitle').textContent = 'Export Complete!';
      $('exportModalMsg').textContent = `Saved ready-to-post ${outW}×${outH}${outTier ? ` (${outTier})` : ''} MP4 (+ .SRT) to:\n${j.outputPath}`;
      $('exportProgressFill').style.width = '100%';
      $('exportModalActions').classList.remove('hidden');
      $('linkDownloadExport').href = j.outputUrl;
      $('btnRevealExport').onclick = () => {
        fetch('/api/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: j.outputPath }),
        });
      };

      // Pre-fill per-platform Postiz copy (unticked by default — opt-in!)
      initPostizDraftCopies(appState.latestDiskExport?.postCopy || null, appState.latestDiskExport?.projectName || null);
      $('btnSendPostiz').disabled = false;
      $('btnSendPostiz').textContent = '🚀 Send to Postiz';
      $('btnSendPostiz').classList.add('hidden');
      $('exportPostizWrap').classList.remove('hidden');
      refreshLatestExportShortcut();
    } else if (j.status === 'error') {
      clearInterval(poll);
      $('exportModalTitle').textContent = 'Export Failed';
      $('exportModalMsg').textContent = j.error;
      $('exportModalActions').classList.remove('hidden');
    }
  }, 500);
}

// ---- Wire Events & Keyboard Shortcuts ----

function bindEvents() {
  $('btnPlay').onclick = togglePlay;
  $('previewFrame').onclick = togglePlay;
  $('btnUndo').onclick = performUndo;
  $('btnRedo').onclick = performRedo;
  $('btnScanDji').onclick = () => scanDji(true);
  $('btnEjectDji').onclick = async () => {
    const btn = $('btnEjectDji');
    btn.disabled = true;
    btn.textContent = '⏳...';
    try {
      const resp = await fetch('/api/dji/eject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not eject DJI');
      showToast(`✓ Safely ejected ${(data.ejected || ['DJI']).join(', ')} — safe to unplug USB-C!`);
      await scanDji();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '⏏ Eject';
    }
  };
  $('btnPickVideo').onclick = () => $('fileVideoInput').click();
  $('btnEmptyPick').onclick = () => $('fileVideoInput').click();
  $('fileVideoInput').onchange = (e) => {
    if (e.target.files?.[0]) uploadLocalVideo(e.target.files[0]);
    e.target.value = '';
  };

  // Drag & drop local video onto dropzone
  const dz = $('dropZone');
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag-over'); };
  dz.ondragleave = () => dz.classList.remove('drag-over');
  dz.ondrop = (e) => {
    e.preventDefault();
    dz.classList.remove('drag-over');
    if (e.dataTransfer.files?.[0]) uploadLocalVideo(e.dataTransfer.files[0]);
  };

  $('btnAddOverlay').onclick = () => $('fileOverlayInput').click();
  $('fileOverlayInput').onchange = (e) => {
    if (e.target.files?.[0]) uploadOverlayFile(e.target.files[0]);
    e.target.value = '';
  };

  if ($('btnCaptionsToggle')) {
    $('btnCaptionsToggle').onclick = () => setShowCaptionsState(!getDesiredShowCaptions());
  }
  if ($('chkShowCaptions')) {
    $('chkShowCaptions').onchange = (e) => setShowCaptionsState(e.target.checked);
  }
  if ($('chkAutoTranscribeImport')) {
    $('chkAutoTranscribeImport').checked = isAutoTranscribeOnImportEnabled();
    $('chkAutoTranscribeImport').onchange = (e) => {
      localStorage.setItem('cutrig_auto_transcribe_import', String(e.target.checked));
      showToast(e.target.checked
        ? 'Auto-transcribe on import enabled.'
        : 'Auto-transcribe on import disabled (import raw clips only).');
    };
  }
  $('btnTranscribe').onclick = runTranscription;
  if ($('btnCheckColab')) $('btnCheckColab').onclick = checkColabConnection;
  if ($('whisperModelSelect')) {
    $('whisperModelSelect').onchange = (e) => {
      const mode = ($('txEngineSelect')?.value || 'local').startsWith('colab:') ? 'colab' : 'local';
      localStorage.setItem(`cutrig_tx_model_${mode}`, e.target.value);
    };
  }
  if ($('txEngineSelect')) {
    $('txEngineSelect').onchange = (e) => {
      localStorage.setItem('cutrig_tx_engine', e.target.value);
      syncTxEngineUi(e.target.value);
    };
  }
  if ($('btnColabToggle')) {
    $('btnColabToggle').onclick = () => {
      const cur = $('txEngineSelect')?.value || localStorage.getItem('cutrig_tx_engine') || 'local';
      const next = cur.startsWith('colab:') ? 'local' : 'colab:T4';
      localStorage.setItem('cutrig_tx_engine', next);
      syncTxEngineUi(next);
      showToast(next === 'local'
        ? 'WhisperX set to Local Mac CPU for upcoming imports.'
        : 'WhisperX set to ⚡ Colab T4 GPU for upcoming imports!');
    };
  }
  $('aiProviderSelect').onchange = (e) => {
    const v = e.target.value;
    $('agyOptionsWrap').classList.toggle('hidden', v !== 'antigravity');
    $('opencodeOptionsWrap').classList.toggle('hidden', v !== 'opencode');
    $('customCliOptionsWrap').classList.toggle('hidden', v !== 'custom_cli');
    $('geminiApiOptionsWrap').classList.toggle('hidden', v !== 'gemini_api');
    const labels = {
      antigravity: '✨ Direct Clip with Antigravity',
      claude: '✨ Direct Clip with Claude Code',
      codex: '✨ Direct Clip with Codex',
      opencode: '✨ Direct Clip with OpenCode',
      custom_cli: '✨ Direct Clip with Custom CLI',
      gemini_api: '✨ Direct Clip with Gemini API',
    };
    $('btnAiAnalyze').textContent = labels[v] || '✨ Direct Clip with AI';
  };
  $('btnRefreshModels').onclick = () => refreshGeminiModels(true);
  $('btnRunAi').onclick = runAiDirector;
  $('btnAiAnalyze').onclick = runAiDirector;
  $('btnExport').onclick = runExport;

  $('btnDownloadSrt').onclick = () => {
    const srt = formatSrt(getRemappedCues());
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${appState.project?.name || 'captions'}.srt`;
    a.click();
  };

  // Tabs
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.onclick = () => switchTab(b.dataset.tab);
  });

  // Style sliders & checkboxes
  $('rngFontSize').oninput = (e) => {
    if (!appState.project) return;
    pushUndo('style_font');
    appState.project.style.fontSizeScale = Number(e.target.value);
    $('valFontSize').textContent = `${Math.round(appState.project.style.fontSizeScale * 100)}%`;
    scheduleProjectSave();
  };
  $('rngVertPos').oninput = (e) => {
    if (!appState.project) return;
    pushUndo('style_ypos');
    appState.project.style.verticalPosition = Number(e.target.value);
    $('valVertPos').textContent = `${Math.round(appState.project.style.verticalPosition * 100)}%`;
    scheduleProjectSave();
  };
  $('rngMaxWords').oninput = (e) => {
    const p = appState.project;
    if (!p) return;
    pushUndo('style_words');
    p.style.maxWordsPerCue = Number(e.target.value);
    $('valMaxWords').textContent = `${p.style.maxWordsPerCue} words`;
    if (p.rawWords?.length) {
      p.cues = groupWordsIntoCues(p.rawWords, p.style.maxWordsPerCue);
      renderCaptionsList();
    }
    scheduleProjectSave();
  };
  $('chkUppercase').onchange = (e) => {
    if (!appState.project) return;
    pushUndo();
    appState.project.style.uppercase = e.target.checked;
    scheduleProjectSave();
  };
  $('chkSafeZones').onchange = (e) => {
    if (!appState.project) return;
    appState.project.style.showSafeZones = e.target.checked;
    scheduleProjectSave();
  };
  $('chkShowHook').onchange = (e) => {
    if (!appState.project) return;
    pushUndo();
    appState.project.style.showOpeningHook = e.target.checked;
    if (e.target.checked) ensurePlayheadInsideHookWindow();
    scheduleProjectSave();
    refreshAllUi();
  };
  $('txtHookHeadline').oninput = (e) => {
    if (!appState.project) return;
    pushUndo('hook_text');
    appState.project.style.openingHookText = e.target.value;
    scheduleProjectSave();
    renderAiDirectorPanel();
  };
  document.querySelectorAll('#hookPosPills .pill-btn').forEach((b) => {
    b.onclick = () => {
      const p = appState.project;
      const preset = HOOK_POS_PRESETS[b.dataset.hookPos];
      if (!p || !preset) return;
      pushUndo();
      p.style.hookPositionX = preset.x;
      p.style.hookPositionY = preset.y;
      if (p.style.showOpeningHook) ensurePlayheadInsideHookWindow();
      scheduleProjectSave();
      refreshAllUi();
    };
  });
  $('rngHookY').oninput = (e) => {
    const p = appState.project;
    if (!p) return;
    pushUndo('hook_layout');
    p.style.hookPositionY = Number(e.target.value);
    $('valHookY').textContent = `${Math.round(p.style.hookPositionY * 100)}%`;
    if (p.style.showOpeningHook) ensurePlayheadInsideHookWindow();
    document.querySelectorAll('#hookPosPills .pill-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.hookPos === matchHookPresetKey(p.style));
    });
    renderAiDirectorPanel();
    scheduleProjectSave();
  };
  $('rngHookX').oninput = (e) => {
    const p = appState.project;
    if (!p) return;
    pushUndo('hook_layout');
    p.style.hookPositionX = Number(e.target.value);
    $('valHookX').textContent = `${Math.round(p.style.hookPositionX * 100)}%`;
    if (p.style.showOpeningHook) ensurePlayheadInsideHookWindow();
    document.querySelectorAll('#hookPosPills .pill-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.hookPos === matchHookPresetKey(p.style));
    });
    renderAiDirectorPanel();
    scheduleProjectSave();
  };
  $('rngHookScale').oninput = (e) => {
    const p = appState.project;
    if (!p) return;
    pushUndo('hook_layout');
    p.style.hookScale = Number(e.target.value);
    $('valHookScale').textContent = `${Math.round(p.style.hookScale * 100)}%`;
    if (p.style.showOpeningHook) ensurePlayheadInsideHookWindow();
    renderAiDirectorPanel();
    scheduleProjectSave();
  };
  $('rngHookDur').oninput = (e) => {
    const p = appState.project;
    if (!p) return;
    pushUndo('hook_layout');
    p.style.hookDurationMs = Number(e.target.value);
    $('valHookDur').textContent = `${(p.style.hookDurationMs / 1000).toFixed(1)}s`;
    if (p.style.showOpeningHook) ensurePlayheadInsideHookWindow();
    renderAiDirectorPanel();
    scheduleProjectSave();
  };
  document.querySelectorAll('#colorModePills .pill-btn').forEach((b) => {
    b.onclick = () => {
      if (!appState.project) return;
      pushUndo();
      appState.project.cutConfig.colorMode = b.dataset.color;
      scheduleProjectSave();
      refreshAllUi();
    };
  });

  // Cut & Trim actions
  $('btnQuickSplit').onclick = () => {
    if (!appState.project) return;
    pushUndo();
    appState.project.timelineSegments = splitSegmentsAt(appState.project.timelineSegments, appState.sourcePosMs);
    scheduleProjectSave();
    refreshAllUi();
    showToast(`Split at ${formatTime(appState.sourcePosMs)}`);
  };
  $('btnQuickCut').onclick = () => {
    if (!appState.project) return;
    if (!appState.cutBracketActive) {
      placeCutBracketOnNextKeptSegment();
      switchTab('cut');
      refreshAllUi();
      showToast('Drag the amber box on the timeline, then click Cut Out!');
      return;
    }
    applyMiddleCut(appState.cutSelStartMs, appState.cutSelEndMs);
  };
  $('btnApplyCut').onclick = () => applyMiddleCut(appState.cutSelStartMs, appState.cutSelEndMs);
  $('btnCutStartNow').onclick = () => {
    if (!appState.project) return;
    appState.cutBracketActive = true;
    appState.cutSelStartMs = Math.round(appState.sourcePosMs);
    if (appState.cutSelEndMs <= appState.cutSelStartMs + 250) {
      appState.cutSelEndMs = Math.min(appState.project.metadata.durationMs, appState.cutSelStartMs + 3000);
    }
    updateCutReadout();
    drawVideoTrack();
  };
  $('btnCutEndNow').onclick = () => {
    if (!appState.project) return;
    appState.cutBracketActive = true;
    appState.cutSelEndMs = Math.round(appState.sourcePosMs);
    if (appState.cutSelStartMs >= appState.cutSelEndMs - 250) {
      appState.cutSelStartMs = Math.max(0, appState.cutSelEndMs - 3000);
    }
    updateCutReadout();
    drawVideoTrack();
  };
  $('btnResetCuts').onclick = () => {
    const p = appState.project;
    if (!p) return;
    pushUndo();
    p.timelineSegments = [{ id: 'seg_0', startMs: 0, endMs: p.metadata.durationMs, isDeleted: false }];
    p.cutConfig.trimStartMs = 0;
    p.cutConfig.trimEndMs = p.metadata.durationMs;
    p.cutConfig.autoCutSilences = false;
    scheduleProjectSave();
    refreshAllUi();
    showToast('All cuts reset');
  };
  $('chkAutoSilence').onchange = (e) => {
    if (!appState.project) return;
    pushUndo();
    appState.project.cutConfig.autoCutSilences = e.target.checked;
    scheduleProjectSave();
    refreshAllUi();
  };
  $('rngTrimStart').oninput = (e) => {
    const p = appState.project;
    if (!p) return;
    pushUndo('trim');
    const v = Number(e.target.value);
    p.cutConfig.trimStartMs = Math.min(v, (p.cutConfig.trimEndMs || p.metadata.durationMs) - 300);
    seekToSourceMs(p.cutConfig.trimStartMs);
    renderCutControls();
    drawVideoTrack();
    scheduleProjectSave();
  };
  $('rngTrimEnd').oninput = (e) => {
    const p = appState.project;
    if (!p) return;
    pushUndo('trim');
    const v = Number(e.target.value);
    p.cutConfig.trimEndMs = Math.max(v, (p.cutConfig.trimStartMs || 0) + 300);
    seekToSourceMs(p.cutConfig.trimEndMs);
    renderCutControls();
    drawVideoTrack();
    scheduleProjectSave();
  };

  // Aspect & Zoom/Pan
  document.querySelectorAll('#aspectPills .pill-btn, #quickAspectPills .pill-btn').forEach((b) => {
    b.onclick = () => {
      if (!appState.project) return;
      pushUndo();
      appState.project.cutConfig.aspectPreset = b.dataset.aspect;
      scheduleProjectSave();
      refreshAllUi();
    };
  });
  $('rngZoom').oninput = (e) => {
    if (!appState.project) return;
    pushUndo('reframe');
    appState.project.cutConfig.videoZoom = Number(e.target.value);
    $('valZoom').textContent = `${appState.project.cutConfig.videoZoom.toFixed(2)}x`;
    applyPreviewTransformAndColor();
    scheduleProjectSave();
  };
  $('rngPanX').oninput = (e) => {
    if (!appState.project) return;
    pushUndo('reframe');
    appState.project.cutConfig.videoPanX = Number(e.target.value);
    $('valPanX').textContent = `${Math.round(appState.project.cutConfig.videoPanX * 100)}%`;
    applyPreviewTransformAndColor();
    scheduleProjectSave();
  };
  $('rngPanY').oninput = (e) => {
    if (!appState.project) return;
    pushUndo('reframe');
    appState.project.cutConfig.videoPanY = Number(e.target.value);
    $('valPanY').textContent = `${Math.round(appState.project.cutConfig.videoPanY * 100)}%`;
    applyPreviewTransformAndColor();
    scheduleProjectSave();
  };
  $('btnResetReframe').onclick = () => {
    if (!appState.project) return;
    pushUndo();
    appState.project.cutConfig.videoZoom = 1.0;
    appState.project.cutConfig.videoPanX = 0;
    appState.project.cutConfig.videoPanY = 0;
    scheduleProjectSave();
    refreshAllUi();
  };
  $('btnAddPunchHere').onclick = () => {
    const p = appState.project;
    if (!p) return;
    pushUndo();
    if (!Array.isArray(p.zoomBeats)) p.zoomBeats = [];
    const dur = p.metadata.durationMs;
    const startMs = Math.max(0, Math.min(dur - 500, Math.round(appState.sourcePosMs)));
    const endMs = Math.min(dur, startMs + 3000);
    p.zoomBeats.push({
      id: `zb_${Date.now().toString(36)}`,
      startMs,
      endMs,
      scale: 1.12,
      mode: 'punch',
      label: 'Punch-In',
    });
    scheduleProjectSave();
    refreshAllUi();
    showToast(`Added 1.12x punch-in (${formatTime(startMs)}–${formatTime(endMs)})!`);
  };

  // Overlay Inspector controls
  const getSelOv = () => appState.project?.overlays.find((o) => o.id === appState.selectedOverlayId);
  document.querySelectorAll('[data-ov-place]').forEach((b) => {
    b.onclick = () => {
      const ov = getSelOv();
      if (!ov) return;
      pushUndo();
      const presets = {
        top: { centerX: 0.5, centerY: 0.25, widthFraction: 0.72, cornerRadiusFraction: 0.08 },
        corner: { centerX: 0.24, centerY: 0.19, widthFraction: 0.30, cornerRadiusFraction: 0.14 },
        pip: { centerX: 0.5, centerY: 0.46, widthFraction: 0.62, cornerRadiusFraction: 0.08 },
        full: { centerX: 0.5, centerY: 0.5, widthFraction: 1.0, cornerRadiusFraction: 0.0 },
      };
      Object.assign(ov, presets[b.dataset.ovPlace]);
      scheduleProjectSave();
      refreshAllUi();
    };
  });
  document.querySelectorAll('#ovCropPills .pill-btn').forEach((b) => {
    b.onclick = () => {
      const ov = getSelOv();
      if (!ov) return;
      pushUndo();
      ov.cropMode = b.dataset.ovCrop;
      scheduleProjectSave();
      refreshAllUi();
    };
  });
  $('btnOvMovePlayhead').onclick = () => {
    const ov = getSelOv();
    if (!ov || !appState.project) return;
    pushUndo();
    const dur = appState.project.metadata.durationMs;
    const len = Math.max(250, ov.endMs - ov.startMs);
    ov.startMs = Math.max(0, Math.min(dur - len, Math.round(appState.sourcePosMs)));
    ov.endMs = ov.startMs + len;
    scheduleProjectSave();
    refreshAllUi();
  };
  $('btnOvDelete').onclick = () => {
    const ov = getSelOv();
    if (!ov || !appState.project) return;
    pushUndo();
    appState.project.overlays = appState.project.overlays.filter((o) => o.id !== ov.id);
    appState.selectedOverlayId = appState.project.overlays[0]?.id || null;
    scheduleProjectSave();
    refreshAllUi();
  };
  $('rngOvSize').oninput = (e) => {
    const ov = getSelOv();
    if (!ov) return;
    pushUndo(`ov_s_${ov.id}`);
    ov.widthFraction = Number(e.target.value);
    $('valOvSize').textContent = `${Math.round(ov.widthFraction * 100)}%`;
    syncLiveOverlays();
    scheduleProjectSave();
  };
  $('rngOvCorner').oninput = (e) => {
    const ov = getSelOv();
    if (!ov) return;
    pushUndo(`ov_c_${ov.id}`);
    ov.cornerRadiusFraction = Number(e.target.value);
    $('valOvCorner').textContent = `${Math.round(ov.cornerRadiusFraction * 100)}%`;
    syncLiveOverlays();
    scheduleProjectSave();
  };
  $('rngOvOpacity').oninput = (e) => {
    const ov = getSelOv();
    if (!ov) return;
    pushUndo(`ov_o_${ov.id}`);
    ov.opacity = Number(e.target.value);
    $('valOvOpacity').textContent = `${Math.round(ov.opacity * 100)}%`;
    syncLiveOverlays();
    scheduleProjectSave();
  };

  // Modals
  $('btnPathsSettings').onclick = async () => {
    const data = await fetch('/api/settings/paths').then((r) => r.json()).catch(() => ({}));
    const p = data.paths || {};
    const s = data.saved || {};
    $('inputPathVolumes').value = s.volumesDir || '';
    $('inputPathVolumes').placeholder = p.volumesDir || '/Volumes';
    $('inputPathData').value = s.dataDir || '';
    $('inputPathData').placeholder = p.dataDir || '';
    $('inputPathInbox').value = s.inboxDir || '';
    $('inputPathInbox').placeholder = p.inboxDir || '';
    $('inputPathProjects').value = s.projectsDir || '';
    $('inputPathProjects').placeholder = p.projectsDir || '';
    $('inputPathExports').value = s.exportsDir || '';
    $('inputPathExports').placeholder = p.exportsDir || '';
    $('inputPathOverlays').value = s.overlaysDir || '';
    $('inputPathOverlays').placeholder = p.overlaysDir || '';
    $('inputPathSkills').value = s.skillsDir || '';
    $('inputPathSkills').placeholder = p.skillsDir || '';
    $('pathsModalStatus').textContent = `Active exports: ${p.exportsDir || ''} • Camera mount: ${p.volumesDir || ''}`;
    $('modalPaths').classList.remove('hidden');
  };
  $('btnClosePathsModal').onclick = () => $('modalPaths').classList.add('hidden');
  $('btnSavePathsModal').onclick = async () => {
    const res = await fetch('/api/settings/paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        volumesDir: $('inputPathVolumes').value.trim(),
        dataDir: $('inputPathData').value.trim(),
        inboxDir: $('inputPathInbox').value.trim(),
        projectsDir: $('inputPathProjects').value.trim(),
        exportsDir: $('inputPathExports').value.trim(),
        overlaysDir: $('inputPathOverlays').value.trim(),
        skillsDir: $('inputPathSkills').value.trim(),
      }),
    }).then((r) => r.json()).catch((e) => ({ error: e.message }));
    if (res.error) {
      $('pathsModalStatus').textContent = `Error: ${res.error}`;
      return;
    }
    $('modalPaths').classList.add('hidden');
    await refreshHealthAndProjects();
    await scanDji();
    showToast('Storage & drive paths updated!');
  };
  $('btnResetPathsModal').onclick = async () => {
    await fetch('/api/settings/paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    $('modalPaths').classList.add('hidden');
    await refreshHealthAndProjects();
    await scanDji();
    showToast('Paths reset to defaults');
  };

  $('btnGeminiKey').onclick = () => {
    $('inputGeminiKey').value = '';
    $('modalGeminiKey').classList.remove('hidden');
  };
  $('btnCloseKeyModal').onclick = () => $('modalGeminiKey').classList.add('hidden');
  $('btnSaveKeyModal').onclick = async () => {
    await fetch('/api/settings/gemini-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: $('inputGeminiKey').value }),
    });
    $('modalGeminiKey').classList.add('hidden');
    await refreshHealthAndProjects();
    await refreshGeminiModels(true);
  };
  $('btnCloseExportModal').onclick = () => $('modalExport').classList.add('hidden');

  // Postiz Settings Modal & Optional Export Publish Flow
  const openPostizModal = async () => {
    const cfg = await fetch('/api/postiz/config').then((r) => r.json()).catch(() => ({}));
    const url = cfg.baseUrl || appState.postiz.baseUrl || '';
    $('inputPostizUrl').value = url;
    $('inputPostizLanUrl').value = cfg.lanUrl || '';
    $('inputPostizKey').value = '';
    const link = $('linkPostizSettingsPage');
    if (url) {
      link.href = `${url.replace(/\/+$/, '')}/settings`;
      link.classList.remove('hidden');
    } else {
      link.classList.add('hidden');
    }
    $('postizModalStatus').textContent = cfg.configured
      ? `Connected (${appState.postiz.channels.length} active channels). Leave key blank to keep saved key, or paste a new one.`
      : 'Optional: enter your Postiz server URL and Public API Key to publish directly after export.';
    $('postizModalChannels').innerHTML = (appState.postiz.channels || [])
      .map((c) => `<span class="skill-pill">✓ ${c.provider}: ${c.name}</span>`)
      .join('');
    $('modalPostiz').classList.remove('hidden');
  };

  $('btnPostizSettings').onclick = openPostizModal;
  $('btnPublishLatest').onclick = () => openPublishModalForExistingExport(appState.latestDiskExport);
  $('btnOpenPostizFromExport').onclick = openPostizModal;
  $('btnClosePostizModal').onclick = () => $('modalPostiz').classList.add('hidden');

  // Keep per-platform edits synced as user tweaks title/caption on the active platform tab
  $('inputPostizTitle').oninput = (e) => {
    const key = appState.activePostizCopyKey || 'default';
    if (!appState.postizDraftCopies[key]) appState.postizDraftCopies[key] = { title: '', content: '', tags: [] };
    appState.postizDraftCopies[key].title = e.target.value;
  };
  $('inputPostizCaption').oninput = (e) => {
    const key = appState.activePostizCopyKey || 'default';
    if (!appState.postizDraftCopies[key]) appState.postizDraftCopies[key] = { title: '', content: '', tags: [] };
    appState.postizDraftCopies[key].content = e.target.value;
  };
  $('btnSavePostizModal').onclick = async () => {
    const baseUrl = $('inputPostizUrl').value.trim();
    const lanUrl = $('inputPostizLanUrl').value.trim();
    const apiKey = $('inputPostizKey').value.trim();
    $('postizModalStatus').textContent = 'Testing connection to Postiz...';
    const body = apiKey ? { baseUrl, lanUrl, apiKey } : { baseUrl, lanUrl };
    const res = await fetch('/api/postiz/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json()).catch((e) => ({ ok: false, warning: e.message }));

    if (res.warning) {
      $('postizModalStatus').textContent = `Saved, but connection check failed: ${res.warning}`;
    } else if (res.configured) {
      await refreshPostizChannels(true);
      $('postizModalStatus').textContent = `✓ Connected! Found ${(res.channels || []).length} active channels.`;
      $('postizModalChannels').innerHTML = (res.channels || [])
        .map((c) => `<span class="skill-pill">✓ ${c.provider}: ${c.name}</span>`)
        .join('');
      showToast(`Connected to Postiz (${(res.channels || []).length} channels)!`);
      setTimeout(() => $('modalPostiz').classList.add('hidden'), 650);
    } else {
      $('postizModalStatus').textContent = 'Paste your Postiz Public API key to enable publishing.';
    }
  };

  $('chkPublishPostiz').onchange = async (e) => {
    const show = e.target.checked;
    $('postizPublishForm').classList.toggle('hidden', !show);
    if (show) {
      initPostizDraftCopies(appState.latestDiskExport?.postCopy || null, appState.latestDiskExport?.projectName || null);
      await refreshPostizChannels(false);
    }
    syncSendPostizButtonVisibility();
  };
  $('btnRefreshPostizChannels').onclick = () => refreshPostizChannels(false);
  $('selPostizMode').onchange = (e) => {
    $('postizScheduleWrap').classList.toggle('hidden', e.target.value !== 'schedule');
    if (e.target.value === 'schedule' && !$('inputPostizSchedule').value) {
      const soon = new Date(Date.now() + 60 * 60 * 1000);
      soon.setMinutes(soon.getMinutes() - soon.getTimezoneOffset());
      $('inputPostizSchedule').value = soon.toISOString().slice(0, 16);
    }
  };
  $('btnSendPostiz').onclick = async () => {
    if (!appState.lastExportPath) {
      showToast('No exported MP4 found.');
      return;
    }
    const selected = [...document.querySelectorAll('#postizChannelsList input[type="checkbox"]:checked')].map((cb) => {
      const provider = cb.dataset.provider;
      const copy = getPlatformCopyForChannel(provider);
      return {
        id: cb.dataset.chId,
        provider,
        name: cb.dataset.chName,
        title: copy.title,
        content: copy.content,
        tags: copy.tags || [],
      };
    });
    if (!selected.length) {
      showToast('Tick at least one channel first.');
      return;
    }

    const mode = $('selPostizMode').value || 'now';
    const youtubePrivacy = $('selPostizYtPrivacy').value || 'public';
    const [tiktokMethod, tiktokPrivacy] = String($('selPostizTikTokMode')?.value || 'UPLOAD:SELF_ONLY').split(':');
    const scheduledDate = mode === 'schedule' ? $('inputPostizSchedule').value : null;

    const btnSend = $('btnSendPostiz');
    const progWrap = $('postizUploadProgress');
    const progStage = $('postizUploadStage');
    const progElapsed = $('postizUploadElapsed');
    const progFill = $('postizUploadFill');

    btnSend.disabled = true;
    btnSend.textContent = '⏳ Uploading to Postiz...';
    progWrap.classList.remove('hidden');
    progStage.textContent = `Uploading MP4 to Postiz (${selected.length} channels)...`;
    progElapsed.textContent = '0.0s';
    progFill.style.width = '20%';
    $('postizPublishStatus').textContent = '';

    const startedAt = performance.now();
    const timer = setInterval(() => {
      const sec = (performance.now() - startedAt) / 1000;
      progElapsed.textContent = `${sec.toFixed(1)}s`;
      progFill.style.width = `${Math.min(92, Math.round(20 + sec * 3.5))}%`;
      if (sec > 4) progStage.textContent = `Uploading video & creating ${selected.length} channel ${mode === 'draft' ? 'drafts' : 'posts'}...`;
    }, 200);

    try {
      const resp = await fetch('/api/postiz/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          exportPath: appState.lastExportPath,
          mode,
          scheduledDate,
          youtubePrivacy,
          tiktokMethod,
          tiktokPrivacy,
          fallbackTitle: appState.postizDraftCopies.default?.title || appState.project?.name || 'New Short',
          channels: selected,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Postiz publish failed');
      clearInterval(timer);
      progFill.style.width = '100%';
      progStage.textContent = 'Sent to Postiz!';
      setTimeout(() => progWrap.classList.add('hidden'), 600);

      btnSend.textContent = `✓ Sent (${mode === 'draft' ? 'Draft' : mode === 'schedule' ? 'Scheduled' : 'Published'})`;
      const igNote = data.instagramTranscoded ? ' (auto-transcoded 1080p copy for Instagram)' : '';
      $('postizPublishStatus').textContent = `✓ Sent to ${data.channelCount} channels on Postiz with per-platform copy${igNote}!`;
      $('linkOpenPostizDash').href = `${(data.postizUrl || appState.postiz.baseUrl).replace(/\/+$/, '')}/launches`;
      $('linkOpenPostizDash').classList.remove('hidden');
      showToast(`Sent to ${data.channelCount} Postiz channels!`);
    } catch (err) {
      clearInterval(timer);
      progWrap.classList.add('hidden');
      btnSend.disabled = false;
      btnSend.textContent = '🚀 Retry Send to Postiz';
      $('postizPublishStatus').textContent = `Error: ${err.message}`;
      showToast(err.message);
    }
  };

  // Keyboard shortcuts (Space, Cmd+Z, Cmd+Shift+Z, S to split, C to cut)
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) performRedo();
      else performUndo();
    } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey) {
      $('btnQuickSplit').click();
    }
  });

  window.addEventListener('resize', () => {
    fitPreviewFrameToViewport();
    drawVideoTrack();
    renderOverlayTrack();
    drawPlayheadAndCanvas();
  });
}

setupVideoTrackInteraction();
bindEvents();
refreshHealthAndProjects();
scanDji();
setInterval(scanDji, 5000);
