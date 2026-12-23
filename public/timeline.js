/**
 * Pure timeline engine shared between the CutRig UI and Node unit tests.
 * Guarantees lossless cut undo (coalescing touching segments cleanly), gapless playback mapping,
 * and cut-seam cue/overlay remapping.
 */

export function coalesceSegments(segments) {
  if (!segments || segments.length <= 1) return segments ? segments.map((s) => ({ ...s })) : [];
  const merged = [];
  for (const seg of segments) {
    if (seg.endMs <= seg.startMs) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.isDeleted === seg.isDeleted && seg.startMs <= prev.endMs + 20) {
      prev.endMs = Math.max(prev.endMs, seg.endMs);
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

export function coalesceRanges(ranges) {
  if (!ranges || ranges.length <= 1) return ranges ? ranges.map((r) => ({ ...r })) : [];
  const sorted = [...ranges].filter((r) => r.endMs > r.startMs).sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && r.startMs <= prev.endMs + 20) {
      prev.endMs = Math.max(prev.endMs, r.endMs);
    } else {
      merged.push({ startMs: Math.round(r.startMs), endMs: Math.round(r.endMs) });
    }
  }
  return merged;
}

export function intersectRanges(a, b, minDurationMs = 150) {
  const out = [];
  for (const ra of a) {
    for (const rb of b) {
      const s = Math.max(ra.startMs, rb.startMs);
      const e = Math.min(ra.endMs, rb.endMs);
      if (e - s >= minDurationMs) {
        out.push({ startMs: s, endMs: e });
      }
    }
  }
  return coalesceRanges(out);
}

export function cutRange(segments, cutStartMs, cutEndMs, minSegmentMs = 150) {
  if (!segments || !segments.length || cutEndMs - cutStartMs < minSegmentMs) return segments;
  const result = [];
  let counter = 0;

  for (const seg of segments) {
    if (cutEndMs <= seg.startMs || cutStartMs >= seg.endMs) {
      result.push({ ...seg });
      continue;
    }

    const effStart = (cutStartMs > seg.startMs && cutStartMs - seg.startMs < minSegmentMs)
      ? seg.startMs
      : Math.max(seg.startMs, cutStartMs);
    const effEnd = (cutEndMs < seg.endMs && seg.endMs - cutEndMs < minSegmentMs)
      ? seg.endMs
      : Math.min(seg.endMs, cutEndMs);

    if (effStart > seg.startMs) {
      result.push({ ...seg, id: `${seg.id}_l_${counter++}`, endMs: effStart });
    }
    if (effEnd > effStart) {
      result.push({
        id: `${seg.id}_cut_${counter++}`,
        startMs: effStart,
        endMs: effEnd,
        isDeleted: true,
      });
    }
    if (seg.endMs > effEnd) {
      result.push({ ...seg, id: `${seg.id}_r_${counter++}`, startMs: effEnd });
    }
  }

  const merged = coalesceSegments(result);
  return merged.some((s) => !s.isDeleted) ? merged : segments;
}

export function splitSegmentsAt(segments, splitMs, minSegmentMs = 250) {
  const out = [];
  let didSplit = false;
  for (const seg of segments) {
    if (!didSplit && splitMs >= seg.startMs + minSegmentMs && splitMs <= seg.endMs - minSegmentMs) {
      didSplit = true;
      out.push({ ...seg, id: `${seg.id}_a_${Math.round(splitMs)}`, endMs: Math.round(splitMs) });
      out.push({ ...seg, id: `${seg.id}_b_${Math.round(splitMs)}`, startMs: Math.round(splitMs) });
    } else {
      out.push({ ...seg });
    }
  }
  return out;
}

export function toggleSegmentDeleted(segments, segmentId) {
  const target = segments.find((s) => s.id === segmentId);
  if (!target) return segments;
  const toggled = segments.map((s) => (s.id === segmentId ? { ...s, isDeleted: !s.isDeleted } : { ...s }));
  if (!toggled.some((s) => !s.isDeleted)) return segments;
  return target.isDeleted ? coalesceSegments(toggled) : toggled;
}

export function resolveKeptRanges(durationMs, cutConfig, speechRanges = [], timelineSegments = []) {
  const safeEnd = (cutConfig?.trimEndMs > 0 && cutConfig.trimEndMs <= durationMs) ? cutConfig.trimEndMs : durationMs;
  const safeStart = Math.max(0, Math.min(cutConfig?.trimStartMs || 0, Math.max(0, safeEnd - 200)));
  if (safeEnd <= safeStart) return [];

  const trimRange = [{ startMs: safeStart, endMs: safeEnd }];
  let kept = trimRange;

  if (timelineSegments && timelineSegments.length > 0) {
    const activeSegs = timelineSegments
      .filter((s) => !s.isDeleted)
      .map((s) => ({ startMs: s.startMs, endMs: s.endMs }));
    kept = intersectRanges(activeSegs, trimRange);
  }
  if (!kept.length) return [];

  if (cutConfig?.autoCutSilences && speechRanges && speechRanges.length > 0) {
    const withSpeech = intersectRanges(kept, speechRanges);
    if (withSpeech.length > 0) kept = withSpeech;
  }
  return coalesceRanges(kept);
}

export function editedToSourceMs(editedMs, keptRanges) {
  if (!keptRanges || !keptRanges.length) return Math.max(0, editedMs);
  let remaining = Math.max(0, editedMs);
  for (let i = 0; i < keptRanges.length; i++) {
    const r = keptRanges[i];
    const dur = Math.max(0, r.endMs - r.startMs);
    if (remaining <= dur || i === keptRanges.length - 1) {
      return r.startMs + Math.min(remaining, dur);
    }
    remaining -= dur;
  }
  return keptRanges[keptRanges.length - 1].endMs;
}

export function sourceToEditedMs(sourceMs, keptRanges) {
  if (!keptRanges || !keptRanges.length) return Math.max(0, sourceMs);
  let offset = 0;
  for (const r of keptRanges) {
    if (sourceMs < r.startMs) return offset;
    if (sourceMs <= r.endMs) return offset + (sourceMs - r.startMs);
    offset += Math.max(0, r.endMs - r.startMs);
  }
  return offset;
}

export function remapCuesToRanges(cues, keptRanges) {
  if (!cues || !cues.length || !keptRanges || !keptRanges.length) return [];
  const remapped = [];

  for (const cue of cues) {
    const byRange = new Map();
    for (const word of cue.words || []) {
      let outOffset = 0;
      for (let i = 0; i < keptRanges.length; i++) {
        const r = keptRanges[i];
        const ovS = Math.max(word.startMs, r.startMs);
        const ovE = Math.min(word.endMs, r.endMs);
        if (ovE > ovS) {
          const newStart = outOffset + (ovS - r.startMs);
          const newEnd = Math.max(newStart + 50, outOffset + (ovE - r.startMs));
          if (!byRange.has(i)) byRange.set(i, []);
          byRange.get(i).push({ ...word, startMs: newStart, endMs: newEnd });
          break;
        }
        outOffset += Math.max(0, r.endMs - r.startMs);
      }
    }

    if (byRange.size === 1) {
      const words = [...byRange.values()][0];
      remapped.push({ ...cue, words });
    } else if (byRange.size > 1) {
      let part = 0;
      for (const words of byRange.values()) {
        remapped.push({
          id: part === 0 ? cue.id : `${cue.id}__part${part}`,
          words,
        });
        part++;
      }
    }
  }
  return remapped;
}

export function remapOverlaysToRanges(overlays, keptRanges) {
  if (!overlays || !overlays.length || !keptRanges || !keptRanges.length) return [];
  const out = [];
  for (const ov of overlays) {
    let outOffset = 0;
    let piece = 0;
    for (const r of keptRanges) {
      const ovS = Math.max(ov.startMs, r.startMs);
      const ovE = Math.min(ov.endMs, r.endMs);
      if (ovE - ovS >= 50) {
        out.push({
          ...ov,
          id: `${ov.id}_p${piece++}`,
          baseId: ov.id,
          startMs: outOffset + (ovS - r.startMs),
          endMs: outOffset + (ovE - r.startMs),
        });
      }
      outOffset += Math.max(0, r.endMs - r.startMs);
    }
  }
  return out;
}

export function remapZoomBeatsToRanges(zoomBeats, keptRanges) {
  if (!zoomBeats || !zoomBeats.length || !keptRanges || !keptRanges.length) return [];
  const out = [];
  for (const zb of zoomBeats) {
    let outOffset = 0;
    let piece = 0;
    for (const r of keptRanges) {
      const zS = Math.max(zb.startMs, r.startMs);
      const zE = Math.min(zb.endMs, r.endMs);
      if (zE - zS >= 120) {
        out.push({
          ...zb,
          id: `${zb.id}_p${piece++}`,
          baseId: zb.id,
          startMs: outOffset + (zS - r.startMs),
          endMs: outOffset + (zE - r.startMs),
        });
      }
      outOffset += Math.max(0, r.endMs - r.startMs);
    }
  }
  return out;
}

export function getActiveZoomMultiplier(remappedZoomBeats, editedPosMs) {
  if (!remappedZoomBeats || !remappedZoomBeats.length) return 1.0;
  let best = 1.0;
  for (const zb of remappedZoomBeats) {
    if (editedPosMs < zb.startMs || editedPosMs > zb.endMs) continue;
    const targetScale = Math.max(1.02, Math.min(1.35, Number(zb.scale ?? 1.12)));
    let mult = targetScale;
    if (zb.mode === 'push') {
      const dur = Math.max(100, zb.endMs - zb.startMs);
      const t = Math.max(0, Math.min(1, (editedPosMs - zb.startMs) / dur));
      // Smoothstep ease for a calm editorial push-in
      const eased = t * t * (3 - 2 * t);
      mult = 1.0 + (targetScale - 1.0) * eased;
    }
    if (mult > best) best = mult;
  }
  return best;
}

export function groupWordsIntoCues(words, maxWordsPerCue = 4) {
  if (!words || !words.length) return [];
  const sentenceEnders = new Set(['.', '?', '!']);
  const clauseBreakers = new Set([',', ';', ':']);
  const trailingWeak = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'but', 'with']);
  const cues = [];
  let bucket = [];
  let cueIdx = 0;

  const flush = () => {
    if (bucket.length) {
      cues.push({ id: `cue_${cueIdx++}`, words: bucket });
      bucket = [];
    }
  };

  for (const w of words) {
    const prev = bucket[bucket.length - 1];
    if (prev) {
      const gap = w.startMs - prev.endMs;
      const chars = bucket.reduce((a, b) => a + b.text.length + 1, 0) + w.text.length;
      const hitPause = gap >= 450;
      const hitLimit = bucket.length >= maxWordsPerCue || (bucket.length >= 2 && chars > 26);
      if (hitPause || hitLimit) {
        const lastClean = prev.text.toLowerCase().replace(/[,;:]+$/, '');
        if (!hitPause && bucket.length >= 3 && trailingWeak.has(lastClean)) {
          const carried = bucket.pop();
          flush();
          bucket.push(carried);
        } else {
          flush();
        }
      }
    }
    bucket.push({ ...w });
    const lastCh = w.text.slice(-1);
    if (sentenceEnders.has(lastCh)) flush();
    else if (clauseBreakers.has(lastCh) && bucket.length >= Math.max(2, maxWordsPerCue - 1)) flush();
  }
  flush();
  return cues;
}

export function computeOutputDimensions(srcWidth, srcHeight, aspectPreset = '9:16') {
  const sw = Math.max(2, Math.round(Number(srcWidth || 1080) / 2) * 2);
  const sh = Math.max(2, Math.round(Number(srcHeight || 1920) / 2) * 2);
  const ratios = { '16:9': 16 / 9, '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1 };
  const targetRatio = ratios[aspectPreset];
  if (!targetRatio) {
    return { width: sw, height: sh };
  }

  const srcRatio = sw / sh;
  let w;
  let h;
  if (Math.abs(srcRatio - targetRatio) < 0.015) {
    w = sw;
    h = sh;
  } else if (srcRatio > targetRatio) {
    h = sh;
    w = sh * targetRatio;
    if (Math.min(sw, sh) >= 1080 && w < 1080) {
      w = 1080;
      h = 1080 / targetRatio;
    }
  } else {
    w = sw;
    h = sw / targetRatio;
  }

  return {
    width: Math.max(2, Math.round(w / 2) * 2),
    height: Math.max(2, Math.round(h / 2) * 2),
  };
}

export function formatResolutionTier(width, height) {
  const longEdge = Math.max(Number(width || 0), Number(height || 0));
  const shortEdge = Math.min(Number(width || 0), Number(height || 0));
  if (longEdge >= 3800 || shortEdge >= 2100) return '4K';
  if (longEdge >= 2800 || shortEdge >= 1600) return '3K';
  if (longEdge >= 2500 || shortEdge >= 1400) return '1440p';
  if (longEdge >= 1850 || shortEdge >= 1050) return '1080p';
  return shortEdge > 0 ? `${shortEdge}p` : '';
}

export function formatTime(ms) {
  const c = Math.max(0, Math.round(ms || 0));
  const totalSec = Math.floor(c / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const tenths = Math.floor((c % 1000) / 100);
  return `${mins}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function formatSrt(cues) {
  const fmt = (ms) => {
    const c = Math.max(0, Math.round(ms));
    const h = Math.floor(c / 3600000);
    const m = Math.floor((c % 3600000) / 60000);
    const s = Math.floor((c % 60000) / 1000);
    const rem = c % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
  };
  return (cues || [])
    .map((cue, idx) => {
      const start = cue.words?.[0]?.startMs ?? 0;
      const end = cue.words?.[cue.words.length - 1]?.endMs ?? start + 400;
      const text = (cue.words || []).map((w) => w.text).join(' ');
      return `${idx + 1}\n${fmt(start)} --> ${fmt(end)}\n${text}`;
    })
    .join('\n\n') + '\n';
}
