/**
 * CutRig — Optional Self-Hosted / Cloud Postiz Publishing Client
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { POSTIZ_CONFIG_FILE, getStudioPaths } from './paths.mjs';
import { HttpError, isPathInside, isSafeHttpUrl } from './security.mjs';
import { probeMedia } from './media.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_POSTIZ_URL = (process.env.POSTIZ_URL || '').trim().replace(/\/+$/, '');
const DEFAULT_POSTIZ_LAN_URL = (process.env.POSTIZ_LAN_URL || '').trim().replace(/\/+$/, '');

export async function getPostizConfig() {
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

export async function savePostizConfig({ baseUrl, lanUrl, apiKey }) {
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
  await fsp.chmod(POSTIZ_CONFIG_FILE, 0o600).catch(() => {});
  return { ...next, configured: Boolean(cleanUrl && cleanKey) };
}

export async function fetchPostizIntegrations(cfg) {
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

export async function resolveFastPostizApiBase(cfg) {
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

export async function uploadVideoToPostiz(cfg, filePath, filename, apiBase = null) {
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

export async function transcodeForInstagram(srcPath, destPath) {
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

export function clampText(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function fitYoutubeTags(rawTags) {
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

export function buildPostizSettings(provider, ch, opts) {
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

export async function publishExportToPostiz(payload) {
  const { exportsDir } = getStudioPaths();
  const cfg = await getPostizConfig();
  if (!cfg.configured) {
    throw new Error('Postiz API key not configured yet. Click "Postiz" in the top bar to connect.');
  }
  const exportPath = path.resolve(String(payload.exportPath || ''));
  if (!isPathInside(exportsDir, exportPath) || !fs.existsSync(exportPath)) {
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
  let igTempDir = null;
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
        igTempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cutrig_ig_'));
        const igTempPath = path.join(igTempDir, 'ig1080p.mp4');
        await transcodeForInstagram(exportPath, igTempPath);
        igMedia = await uploadVideoToPostiz(cfg, igTempPath, path.basename(exportPath, '.mp4') + '_ig1080p.mp4', apiBase);
        instagramTranscoded = true;
        console.log(`[Postiz] IG copy uploaded: id=${igMedia.id} path=${igMedia.path}`);
      } else {
        igMedia = masterMedia;
      }
    }

    const mode = ['now', 'draft', 'schedule'].includes(payload.mode) ? payload.mode : 'now';
    let postDate;
    if (mode === 'schedule') {
      const parsedTs = payload.scheduledDate ? Date.parse(String(payload.scheduledDate)) : Number.NaN;
      if (!Number.isFinite(parsedTs)) {
        throw new HttpError(400, 'A valid scheduledDate is required when mode is "schedule".');
      }
      postDate = new Date(parsedTs).toISOString();
    } else {
      postDate = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    }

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
    if (igTempDir) {
      await fsp.rm(igTempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
