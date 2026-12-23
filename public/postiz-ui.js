/**
 * CutRig — Optional Postiz Multi-Platform Publishing UI Module
 */

import { $, escapeHtml, showToast } from './ui-utils.js';

export function extractHashtagsFromText(text, fallbackTags = []) {
  const matches = String(text || '').match(/#[A-Za-z0-9_]+/g);
  return matches && matches.length ? [...new Set(matches)] : fallbackTags;
}

export function canonicalProviderKey(provider) {
  const p = String(provider || '').toLowerCase();
  if (p.startsWith('instagram')) return 'instagram';
  if (p.startsWith('tiktok')) return 'tiktok';
  if (p.startsWith('linkedin')) return 'linkedin';
  return p;
}

export function createPostizUi({ appState, formatResolutionTier }) {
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
      `<button type="button" class="copy-tab-btn ${k === appState.activePostizCopyKey ? 'active' : ''}" data-pz-copy="${escapeHtml(k)}">${escapeHtml(labels[k] || k)}</button>`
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
      const providerIcons = {
        youtube: '▶ YouTube',
        instagram: '📸 Instagram',
        'instagram-standalone': '📸 Instagram',
        facebook: '📘 Facebook',
        tiktok: '🎵 TikTok',
        'tiktok-business': '🎵 TikTok',
        x: '𝕏 X',
        linkedin: '💼 LinkedIn',
      };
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

  async function refreshPostizChannels(quiet = true) {
    try {
      const data = await fetch('/api/postiz/channels').then((r) => r.json());
      appState.postiz.configured = Boolean(data.configured);
      appState.postiz.baseUrl = data.baseUrl || '';
      appState.postiz.channels = Array.isArray(data.channels) ? data.channels : [];
      const btn = $('btnPostizSettings');
      if (btn) {
        btn.textContent = appState.postiz.configured
          ? `🟢 Postiz (${appState.postiz.channels.length})`
          : '🚀 Postiz (Optional)';
      }
      if (!quiet && data.error) showToast(`Postiz: ${data.error}`);
      renderExportPostizForm();
    } catch {
      // ignore transient offline error
    }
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

  return {
    initPostizDraftCopies,
    getPlatformCopyForChannel,
    renderPostizCopyEditorTabs,
    syncSendPostizButtonVisibility,
    updatePostizIgTranscodeNote,
    renderExportPostizForm,
    refreshPostizChannels,
    refreshLatestExportShortcut,
    openPublishModalForExistingExport,
  };
}
