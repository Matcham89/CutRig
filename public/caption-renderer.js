/**
 * Shared pixel-identical Canvas 2D Caption & Hook Headline Renderer.
 * Used for BOTH live 60fps preview in the browser AND generating crisp transparent
 * 1080x1920 PNG plates for FFmpeg hardware VideoToolbox export!
 */

export const CAPTION_PRESETS = {
  active_purple: {
    id: 'active_purple',
    name: 'Purple Pill',
    subtitle: 'White text + purple active highlight',
    accent: '#8B5CF6',
    secondary: '#F59E0B',
  },
  active_gold: {
    id: 'active_gold',
    name: 'Gold Pop',
    subtitle: 'White text + gold word emphasis',
    accent: '#F59E0B',
    secondary: '#A855F7',
  },
  bold_pop: {
    id: 'bold_pop',
    name: 'Bold Creator',
    subtitle: 'Punchy stroke + purple word pop',
    accent: '#A855F7',
    secondary: '#FBBF24',
  },
  minimal_clean: {
    id: 'minimal_clean',
    name: 'Minimal Clean',
    subtitle: 'Editorial white + crisp underline',
    accent: '#A78BFA',
    secondary: '#F59E0B',
  },
  contrast_box: {
    id: 'contrast_box',
    name: 'Contrast Box',
    subtitle: 'Dark pill card + purple/gold accent',
    accent: '#C084FC',
    secondary: '#FBBF24',
  },
};

export function findActiveCue(cues, timeMs) {
  for (const cue of cues || []) {
    const words = cue.words || [];
    if (!words.length) continue;
    const start = words[0].startMs;
    const end = words[words.length - 1].endMs;
    if (timeMs >= start && timeMs <= end) {
      let activeIdx = words.findIndex((w) => timeMs >= w.startMs && timeMs <= w.endMs);
      if (activeIdx === -1) {
        activeIdx = 0;
        for (let i = words.length - 1; i >= 0; i--) {
          if (words[i].startMs <= timeMs) {
            activeIdx = i;
            break;
          }
        }
      }
      return { cue, activeWordIndex: activeIdx };
    }
  }
  return null;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export function drawOpeningHook(ctx, width, height, style, timeMs) {
  if (!style?.showOpeningHook || !style?.openingHookText?.trim()) return;
  const hookDurMs = Math.max(800, Number(style.hookDurationMs ?? 2800));
  if (timeMs < 0 || timeMs > hookDurMs) return;

  const text = style.openingHookText.trim();
  const hookScale = Math.max(0.65, Math.min(1.6, Number(style.hookScale ?? 1.0)));
  const hookPosX = Math.max(0.05, Math.min(0.95, Number(style.hookPositionX ?? 0.50)));
  const hookPosY = Math.max(0.05, Math.min(0.92, Number(style.hookPositionY ?? 0.16)));

  const refDim = Math.min(width, height);
  const fontSize = Math.round(refDim * 0.052 * hookScale);
  ctx.save();
  ctx.font = `800 ${fontSize}px -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';

  const maxW = width * 0.80;
  const words = text.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const test = cur ? `${cur} ${w}` : w;
    if (cur && ctx.measureText(test).width > maxW) {
      lines.push(cur);
      cur = w;
    } else {
      cur = test;
    }
  }
  if (cur) lines.push(cur);

  const lineH = fontSize * 1.28;
  const widest = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const padX = fontSize * 0.6;
  const padY = fontSize * 0.42;
  const boxW = Math.min(width * 0.90, widest + padX * 2);
  const boxH = lines.length * lineH + padY * 1.6;
  const rawX = width * hookPosX - boxW / 2;
  const rawY = height * hookPosY - boxH / 2;
  const boxX = Math.max(width * 0.05, Math.min(width * 0.95 - boxW, rawX));
  const boxY = Math.max(height * 0.04, Math.min(height * 0.92 - boxH, rawY));

  // Sleek frosted dark card with purple border accent
  ctx.fillStyle = 'rgba(14, 14, 20, 0.84)';
  drawRoundedRect(ctx, boxX, boxY, boxW, boxH, fontSize * 0.36);
  ctx.fill();

  ctx.strokeStyle = 'rgba(139, 92, 246, 0.85)';
  ctx.lineWidth = Math.max(2, refDim * 0.0035);
  drawRoundedRect(ctx, boxX, boxY, boxW, boxH, fontSize * 0.36);
  ctx.stroke();

  ctx.fillStyle = '#FFFFFF';
  const textCenterX = boxX + boxW / 2;
  lines.forEach((line, i) => {
    const y = boxY + padY + lineH * (i + 0.45);
    ctx.fillText(line, textCenterX, y);
  });
  ctx.restore();
}

export function drawCaptionFrame(ctx, width, height, cues, timeMs, style, showSafeZones = false) {
  ctx.clearRect(0, 0, width, height);

  // Optional opening hook banner (first 2.8s)
  drawOpeningHook(ctx, width, height, style, timeMs);

  if (style?.showCaptions !== false) {
    const lookup = findActiveCue(cues, timeMs);
    if (lookup) {
      drawCue(ctx, width, height, lookup.cue, lookup.activeWordIndex, style);
    }
  }

  if (showSafeZones) {
    ctx.save();
    const rightRailW = width * 0.17;
    const bottomBarH = height * 0.19;
    ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
    ctx.fillRect(width - rightRailW, height * 0.42, rightRailW, height * 0.39);
    ctx.fillRect(0, height - bottomBarH, width, bottomBarH);
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
    ctx.lineWidth = 2;
    ctx.strokeRect(width * 0.08, height * 0.12, width * 0.84, height * 0.69);
    ctx.restore();
  }
}

export function drawCue(ctx, width, height, cue, activeWordIndex, style) {
  const words = cue.words || [];
  if (!words.length || width <= 0 || height <= 0) return;

  const preset = CAPTION_PRESETS[style?.preset] || CAPTION_PRESETS.active_purple;
  const fontScale = Number(style?.fontSizeScale ?? 1.0);
  const vertPos = Number(style?.verticalPosition ?? 0.74);
  const uppercase = Boolean(style?.uppercase) || preset.id === 'bold_pop';

  const refDim = Math.min(width, height);
  const basePx = refDim * 0.068 * fontScale;
  const weight = preset.id === 'bold_pop' ? 900 : preset.id === 'minimal_clean' ? 700 : 800;

  ctx.save();
  ctx.font = `${weight} ${basePx}px -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", sans-serif`;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  const displayWords = words.map((w) => ({
    word: w,
    label: uppercase ? String(w.text || '').toUpperCase() : String(w.text || ''),
  }));

  const maxLineW = width * 0.84;
  const spaceW = ctx.measureText(' ').width;

  const lines = [];
  let curLine = [];
  let curW = 0;
  displayWords.forEach((dw, idx) => {
    const ww = ctx.measureText(dw.label).width;
    const needed = curLine.length ? spaceW + ww : ww;
    if (curLine.length && curW + needed > maxLineW) {
      lines.push(curLine);
      curLine = [idx];
      curW = ww;
    } else {
      curLine.push(idx);
      curW += needed;
    }
  });
  if (curLine.length) lines.push(curLine);

  const ascent = basePx * 0.82;
  const descent = basePx * 0.22;
  const lineHeight = (ascent + descent) * 1.24;
  const totalH = lineHeight * lines.length;
  const topY = height * vertPos - totalH / 2;

  // Contrast Box backdrop
  if (preset.id === 'contrast_box') {
    let widest = 0;
    for (const line of lines) {
      const lw = line.reduce((s, idx) => s + ctx.measureText(displayWords[idx].label).width, 0) +
        spaceW * Math.max(0, line.length - 1);
      if (lw > widest) widest = lw;
    }
    const padH = basePx * 0.42;
    const padV = basePx * 0.28;
    ctx.fillStyle = 'rgba(16, 16, 22, 0.78)';
    drawRoundedRect(ctx, (width - widest) / 2 - padH, topY - padV, widest + padH * 2, totalH + padV * 1.6, basePx * 0.34);
    ctx.fill();
  }

  const strokeW = preset.id === 'bold_pop' ? basePx * 0.19
    : preset.id === 'minimal_clean' ? basePx * 0.07
    : preset.id === 'contrast_box' ? basePx * 0.06
    : basePx * 0.14;

  lines.forEach((wordIndices, lineIdx) => {
    const widths = wordIndices.map((idx) => ctx.measureText(displayWords[idx].label).width);
    const lineW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, wordIndices.length - 1);
    let cursorX = (width - lineW) / 2;
    const baselineY = topY + lineIdx * lineHeight + ascent;

    wordIndices.forEach((wordIdx, pos) => {
      const { word, label } = displayWords[wordIdx];
      const ww = widths[pos];
      const isActive = wordIdx === activeWordIndex;
      const isEmp = Boolean(word.emphasized);
      const wordAccent = isEmp ? preset.secondary : preset.accent;

      if (isActive && preset.id === 'active_purple') {
        const padX = basePx * 0.22;
        const padT = basePx * 0.14;
        const padB = basePx * 0.14;
        ctx.fillStyle = wordAccent;
        drawRoundedRect(ctx, cursorX - padX, baselineY - ascent - padT, ww + padX * 2, ascent + descent + padT + padB, basePx * 0.26);
        ctx.fill();
      }

      if (isActive && preset.id === 'minimal_clean') {
        ctx.strokeStyle = wordAccent;
        ctx.lineWidth = basePx * 0.10;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(cursorX, baselineY + descent + basePx * 0.06);
        ctx.lineTo(cursorX + ww, baselineY + descent + basePx * 0.06);
        ctx.stroke();
      }

      let fillColor = '#FFFFFF';
      if (isActive && preset.id === 'active_purple') fillColor = '#FFFFFF';
      else if (isActive && (preset.id === 'active_gold' || preset.id === 'bold_pop' || preset.id === 'contrast_box')) fillColor = wordAccent;
      else if (isEmp && !isActive) fillColor = preset.secondary;

      const scale = (isActive && (preset.id === 'bold_pop' || preset.id === 'active_gold')) ? 1.08 : 1.0;

      ctx.save();
      if (scale !== 1.0) {
        const px = cursorX + ww / 2;
        const py = baselineY - ascent / 2;
        ctx.translate(px, py);
        ctx.scale(scale, scale);
        ctx.translate(-px, -py);
      }

      ctx.shadowColor = 'rgba(0, 0, 0, 0.78)';
      ctx.shadowBlur = basePx * 0.18;
      ctx.shadowOffsetY = basePx * 0.06;

      if (preset.id !== 'contrast_box') {
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = 'rgba(10, 10, 14, 0.92)';
        ctx.lineWidth = strokeW;
        ctx.strokeText(label, cursorX, baselineY);
      }

      ctx.fillStyle = fillColor;
      ctx.fillText(label, cursorX, baselineY);
      ctx.restore();

      cursorX += ww + spaceW;
    });
  });

  ctx.restore();
}

/**
 * Generates timed transparent PNG data URLs for every unique caption/hook visual state
 * across the connected timeline so FFmpeg burns 100% pixel-identical captions!
 * Yields periodically so long-form 4K exports never freeze the browser main thread.
 */
export async function renderExportCaptionPlates(cues, style, totalDurMs, outWidth, outHeight, onProgress = null) {
  const showCaptions = style?.showCaptions !== false;
  const hookDurMs = Math.max(800, Number(style?.hookDurationMs ?? 2800));
  const events = new Set([0, Math.round(totalDurMs)]);
  if (style?.showOpeningHook && style?.openingHookText?.trim()) {
    events.add(Math.min(hookDurMs, Math.round(totalDurMs)));
  }
  if (showCaptions) {
    for (const cue of cues || []) {
      for (const w of cue.words || []) {
        events.add(Math.max(0, Math.min(Math.round(totalDurMs), Math.round(w.startMs))));
        events.add(Math.max(0, Math.min(Math.round(totalDurMs), Math.round(w.endMs))));
      }
    }
  }

  const sortedTimes = [...events].sort((a, b) => a - b);
  const candidates = [];
  for (let i = 0; i < sortedTimes.length - 1; i++) {
    const startMs = sortedTimes[i];
    const endMs = sortedTimes[i + 1];
    if (endMs - startMs < 15) continue;
    const midMs = Math.floor((startMs + endMs) / 2);
    const hasHook = Boolean(style?.showOpeningHook && style?.openingHookText?.trim() && midMs <= hookDurMs);
    const hasCue = showCaptions && Boolean(findActiveCue(cues, midMs));
    if (!hasHook && !hasCue) continue;
    candidates.push({ startMs, endMs, midMs });
  }

  if (!candidates.length) return [];

  const canvas = document.createElement('canvas');
  canvas.width = outWidth;
  canvas.height = outHeight;
  const ctx = canvas.getContext('2d');

  const frames = [];
  for (let i = 0; i < candidates.length; i++) {
    const { startMs, endMs, midMs } = candidates[i];
    drawCaptionFrame(ctx, outWidth, outHeight, cues, midMs, style, false);
    frames.push({
      startMs,
      endMs,
      pngDataUrl: canvas.toDataURL('image/png'),
    });
    if ((i + 1) % 20 === 0 && i + 1 < candidates.length) {
      if (typeof onProgress === 'function') onProgress(i + 1, candidates.length);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  if (typeof onProgress === 'function') onProgress(candidates.length, candidates.length);
  return frames;
}
