/**
 * CutRig — Pluggable Headless AI CLI & Gemini Editorial Director
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { STUDIO_ROOT, GEMINI_KEY_FILE, getStudioPaths, findCliBin } from './paths.mjs';

const ACTIVE_SKILL_NAMES = ['short-form-hook-director', 'short-form-content-editor'];
const MAX_CLI_BUFFER_BYTES = 16 * 1024 * 1024;

export async function getGeminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  if (process.env.GOOGLE_API_KEY) return process.env.GOOGLE_API_KEY.trim();
  try {
    const key = (await fsp.readFile(GEMINI_KEY_FILE, 'utf8')).trim();
    return key || null;
  } catch {
    return null;
  }
}

export async function saveGeminiApiKey(key) {
  const cleaned = String(key || '').trim();
  if (!cleaned) {
    await fsp.unlink(GEMINI_KEY_FILE).catch(() => {});
    return;
  }
  await fsp.writeFile(GEMINI_KEY_FILE, cleaned + '\n', { mode: 0o600 });
  await fsp.chmod(GEMINI_KEY_FILE, 0o600).catch(() => {});
}

export async function listLiveGeminiModels() {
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
    getStudioPaths().skillsDir,
    path.join(STUDIO_ROOT, 'skills'),
  ].filter(Boolean))];
}

function stripFrontmatter(md) {
  return String(md || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
}

export function loadActiveEditorialSkills() {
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

export function normalizeDirectorResult(parsed, meta) {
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

  const suggestedCuts = (Array.isArray(parsed.suggestedCuts) ? parsed.suggestedCuts : [])
    .map((c) => {
      const startMs = Math.max(0, Math.round(Number(c?.startMs ?? 0)));
      const endMs = Math.max(0, Math.round(Number(c?.endMs ?? 0)));
      return {
        startMs,
        endMs,
        label: String(c?.label || 'Cut').trim(),
        reason: String(c?.reason || '').trim(),
      };
    })
    .filter((c) => Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.endMs > c.startMs);

  const wordFixes = (Array.isArray(parsed.wordFixes) ? parsed.wordFixes : [])
    .map((f) => ({
      wordId: String(f?.wordId || '').trim(),
      fixedText: String(f?.fixedText || '').trim(),
    }))
    .filter((f) => f.wordId && f.fixedText);

  const emphasisWordIds = (Array.isArray(parsed.emphasisWordIds) ? parsed.emphasisWordIds : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean);

  return {
    generatedAt: Date.now(),
    ...meta,
    suggestedCuts,
    wordFixes,
    emphasisWordIds,
    openingHook: primaryHook,
    openingHooks,
    hookCritique: String(parsed.hookCritique || '').trim(),
    brollSuggestions,
    postCopy: parsed.postCopy || { title: '', description: '', hashtags: [] },
  };
}

export function buildEditorialPrompt(project) {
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
    prompt: `You are a sharp, authentic late-2026 talking-head video editor assisting a creator filming on a camera or phone.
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
    "title": "Punchy searchable title under 60 chars",
    "description": "First 125 chars act as a second hook; 2 short authentic lines max",
    "hashtags": ["#shorts", "#creator", "#devops"],
    "platforms": {
      "youtube": { "title": "Searchable title under 60 chars", "description": "2 short lines + value takeaway", "hashtags": ["#shorts", "#devops", "#tech"] },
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

export function extractJsonObject(rawText) {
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

export function splitCommandArgs(cmdStr) {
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

export function spawnWithStdin(bin, args, stdinText, { timeoutMs = 150_000, onStdoutLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: STUDIO_ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const killHard = () => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 2000).unref();
    };

    const timer = setTimeout(() => {
      killHard();
      finish(new Error(`Headless CLI (${path.basename(bin)}) timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    // Prevent unhandled EPIPE if the CLI exits before reading large stdin transcripts
    child.stdin.on('error', () => {});

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      if (stdout.length < MAX_CLI_BUFFER_BYTES) {
        stdout += str.slice(0, MAX_CLI_BUFFER_BYTES - stdout.length);
      }
      if (typeof onStdoutLine === 'function') {
        lineBuf += str;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        for (const line of lines) {
          const early = onStdoutLine(line);
          if (early !== undefined) {
            killHard();
            finish(null, { stdout, stderr, early });
            return;
          }
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      if (stderr.length < MAX_CLI_BUFFER_BYTES) {
        stderr += str.slice(0, MAX_CLI_BUFFER_BYTES - stderr.length);
      }
    });
    child.on('error', (err) => {
      finish(new Error(`Could not launch ${bin}: ${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      if (typeof onStdoutLine === 'function' && lineBuf.trim()) {
        const early = onStdoutLine(lineBuf);
        if (early !== undefined) {
          finish(null, { stdout, stderr, early });
          return;
        }
      }
      if (code === 0) finish(null, { stdout, stderr });
      else finish(new Error(`${path.basename(bin)} exited with code ${code}: ${(stderr || stdout).trim().slice(-320)}`));
    });
    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

export async function runHeadlessCliDirector(project, provider, opts = {}, saveProjectFn = null) {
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
    const bin = findCliBin('agy');
    if (!bin) throw new Error('Antigravity CLI (agy) not found on PATH. Choose another CLI (Claude, Codex, OpenCode, or Custom CLI).');
    const safeEffort = ['low', 'medium', 'high'].includes(String(opts.effort || 'low').toLowerCase())
      ? String(opts.effort || 'low').toLowerCase()
      : 'low';
    const ndjsonTurn = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
    const { stdout, early } = await spawnWithStdin(
      bin,
      ['--input-format=stream-json', '--output-format=stream-json', '--disable-slash-commands', `--effort=${safeEffort}`],
      ndjsonTurn,
      {
        timeoutMs: 150_000,
        onStdoutLine: (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return undefined;
          try {
            const evt = JSON.parse(trimmed);
            if (evt.event === 'result' && evt.result) return evt.result;
          } catch {
            // ignore non-JSON line
          }
          return undefined;
        },
      },
    );
    const outer = early || extractJsonObject(stdout);
    if (outer.status && outer.status !== 'SUCCESS') {
      throw new Error(`Antigravity CLI returned status ${outer.status}${outer.error ? `: ${outer.error}` : ''}`);
    }
    rawOutput = outer.response || stdout;
    durationSeconds = outer.duration_seconds || ((Date.now() - startedAt) / 1000);
    modelLabel = `Antigravity CLI (${safeEffort})`;
  } else if (provider === 'claude') {
    const bin = findCliBin('claude');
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
    const bin = findCliBin('codex');
    if (!bin) throw new Error('Codex CLI (codex) not found on PATH.');
    const { stdout } = await spawnWithStdin(bin, ['exec', '-'], prompt);
    rawOutput = stdout;
    durationSeconds = (Date.now() - startedAt) / 1000;
    modelLabel = 'Codex CLI';
  } else if (provider === 'opencode') {
    const bin = findCliBin('opencode');
    if (!bin) throw new Error('OpenCode CLI (opencode) not found on PATH.');
    const args = ['run'];
    const ocModel = String(opts.opencodeModel || '').trim();
    if (ocModel) args.push('--model', ocModel);
    const { stdout } = await spawnWithStdin(bin, args, prompt);
    rawOutput = stdout;
    durationSeconds = (Date.now() - startedAt) / 1000;
    modelLabel = ocModel ? `OpenCode (${ocModel})` : 'OpenCode CLI';
  } else if (provider === 'custom_cli') {
    const cmdStr = String(opts.customCliCmd || '').trim();
    if (!cmdStr) throw new Error('Enter a headless CLI command (for example: opencode run, claude -p, codex exec -, or ollama run qwen3).');
    const parts = splitCommandArgs(cmdStr);
    if (!parts.length || !parts[0]) {
      throw new Error('Enter a valid headless CLI command.');
    }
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
  if (typeof saveProjectFn === 'function') await saveProjectFn(project);
  return directorResult;
}

export async function runGeminiDirector(project, requestedModel = '', saveProjectFn = null) {
  const apiKey = await getGeminiApiKey();
  if (!apiKey) {
    throw new Error('No Gemini API key configured. Use a local headless CLI (agy, claude, codex, opencode) or add a Gemini API key.');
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
  if (typeof saveProjectFn === 'function') await saveProjectFn(project);
  return directorResult;
}
