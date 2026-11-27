// Covers and publishing pack for the current export. Everything is prepared
// locally; Studio never uploads or publishes anything.
const COVER_LABELS = { hook: 'Hook frame', whole: 'Whole painting', closeup: 'Closest detail' };
const STATUS_MARK = { done: '✓', todo: '○', warning: '!', info: '·' };

export function mountPublishPack(host, { api, getProject, runBusy = (_button, _text, action) => action(), onSaved = () => {} }) {
  const panel = document.createElement('details');
  panel.className = 'publish-pack'; panel.id = 'publish-pack'; panel.hidden = true;
  panel.innerHTML = `<summary>Covers &amp; publishing pack <span data-role="badge" class="readiness-badge"></span></summary>
    <p class="hint">Prepared on this computer from the current export. Nothing is uploaded; publishing stays your action in each app.</p>
    <section class="publish-section" aria-labelledby="cover-heading">
      <h4 id="cover-heading">Covers</h4>
      <div class="cover-controls">
        <label>Cover text (up to 5 words, optional)<input id="cover-text" type="text" maxlength="32" autocomplete="off" /></label>
        <button type="button" id="make-covers" class="secondary-btn">Make covers</button>
      </div>
      <p class="hint" data-role="cover-status" role="status"></p>
      <div class="cover-grid" id="cover-grid"></div>
    </section>
    <section class="publish-section" aria-labelledby="platform-heading">
      <h4 id="platform-heading">Text per platform</h4>
      <p class="hint" data-role="keyword"></p>
      <div class="platform-copy" id="platform-copy"></div>
    </section>
    <section class="publish-section" aria-labelledby="checklist-heading">
      <h4 id="checklist-heading">Before you post</h4>
      <ul class="publish-checklist" id="publish-checklist"></ul>
    </section>
    <div class="action-row"><button type="button" id="export-publish-pack" class="primary">Export publishing pack</button>
      <a id="publish-pack-download" class="primary-link" hidden download>Download pack</a>
      <span class="hint" data-role="pack-status" role="status"></span></div>`;
  host.append(panel);
  const $ = (selector) => panel.querySelector(selector);
  const local = { epoch: 0, controller: null, view: null, textTouched: false };

  function coverCard(candidate) {
    const card = document.createElement('figure'); card.className = 'cover-card'; card.dataset.cover = candidate.id;
    const image = document.createElement('img');
    image.src = candidate.text_url || candidate.url; image.alt = `${COVER_LABELS[candidate.id] || candidate.id} cover`; image.loading = 'lazy';
    const caption = document.createElement('figcaption');
    const title = document.createElement('strong'); title.textContent = COVER_LABELS[candidate.id] || candidate.id; caption.append(title);
    if (candidate.legibility) {
      const badge = document.createElement('span');
      badge.className = `readiness-badge cover-legibility`; badge.dataset.state = candidate.legibility.passed ? 'ok' : 'warning';
      badge.textContent = candidate.legibility.passed ? 'legible small' : 'check text';
      badge.title = `Contrast ${candidate.legibility.contrast_ratio}:1 · letters ${candidate.legibility.thumbnail_cap_height_px}px at ${candidate.legibility.thumbnail}${candidate.legibility.grid_safe ? ' · inside the 3:4 grid crop' : ' · outside the 3:4 grid crop'}`;
      caption.append(' ', badge);
    }
    const links = document.createElement('span'); links.className = 'cover-links';
    for (const [label, url] of [['Plain', candidate.url], ['With text', candidate.text_url]]) {
      if (!url) continue;
      const link = document.createElement('a'); link.href = url; link.download = ''; link.textContent = label; links.append(link);
    }
    caption.append(links);
    card.append(image, caption);
    return card;
  }

  function copyBlock(entry) {
    const block = document.createElement('div'); block.className = 'platform-block'; block.dataset.platform = entry.platform;
    const head = document.createElement('div'); head.className = 'platform-head';
    const name = document.createElement('strong'); name.textContent = entry.label;
    const badge = document.createElement('span'); badge.className = 'readiness-badge'; badge.dataset.state = entry.ready ? 'ok' : 'warning';
    badge.textContent = entry.ready ? 'ready' : 'needs a fix';
    const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'secondary-btn'; copy.textContent = 'Copy';
    head.append(name, badge, copy);
    const text = document.createElement('textarea'); text.readOnly = true; text.rows = entry.platform === 'tiktok' ? 4 : 6;
    text.value = entry.platform === 'youtube_shorts' ? `${entry.fields.title}\n\n${entry.fields.description}` : entry.fields.caption;
    text.setAttribute('aria-label', `${entry.label} text`);
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(text.value); copy.textContent = 'Copied'; }
      catch { text.select(); copy.textContent = 'Select and copy'; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1800);
    };
    block.append(head, text);
    for (const issue of entry.issues || []) { const line = document.createElement('p'); line.className = 'quality-warning'; line.textContent = issue; block.append(line); }
    return block;
  }

  function draw(view) {
    local.view = view;
    const project = getProject();
    const todo = (view.checklist || []).filter((item) => item.status === 'todo' || item.status === 'warning').length;
    $('[data-role="badge"]').textContent = !view.render ? 'render first' : todo ? `${todo} to check` : 'ready';
    $('[data-role="badge"]').dataset.state = !view.render || todo ? 'warning' : 'ok';
    const textField = $('#cover-text');
    if (!local.textTouched || textField.dataset.project !== project?.id) { textField.value = view.cover_text || ''; textField.dataset.project = project?.id || ''; local.textTouched = false; }
    $('#make-covers').disabled = !view.can_make_covers;
    $('#make-covers').textContent = view.covers ? 'Make covers again' : 'Make covers';
    const status = view.covers
      ? `${view.covers.candidates.length} cover${view.covers.candidates.length === 1 ? '' : 's'} from this export at ${view.covers.width}×${view.covers.height}. ${(view.covers.skipped || []).map((item) => item.reason).join(' ')} ${view.covers.note || ''}`
      : view.covers_reason || 'Covers are frames of this export without captions: the hook, the whole painting and the closest detail.';
    $('[data-role="cover-status"]').textContent = status.trim();
    $('#cover-grid').replaceChildren(...(view.covers?.candidates || []).map(coverCard));
    $('[data-role="keyword"]').textContent = view.copy_reason || view.keyword?.note || '';
    $('#platform-copy').replaceChildren(...(view.copy || []).map(copyBlock));
    $('#publish-checklist').replaceChildren(...(view.checklist || []).map((item) => {
      const row = document.createElement('li'); row.className = `checklist-${item.status}`; row.dataset.item = item.id;
      const mark = document.createElement('span'); mark.className = 'checklist-mark'; mark.textContent = STATUS_MARK[item.status] || '·'; mark.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span'); text.textContent = item.text;
      row.append(mark, text); return row;
    }));
    $('#export-publish-pack').disabled = !view.can_pack;
    const download = $('#publish-pack-download');
    download.hidden = !view.pack;
    if (view.pack) { download.href = view.pack.url; download.download = view.pack.download_name || 'publish-pack.zip'; }
    $('[data-role="pack-status"]').textContent = view.pack
      ? `Pack ready: ${view.pack.files.length} files, ${(view.pack.bytes / 1048576).toFixed(1)} MB.`
      : view.pack_reason || 'The pack holds the video, captions, covers, the text for each platform and this checklist.';
  }

  async function refresh() {
    const project = getProject(); const epoch = ++local.epoch;
    local.controller?.abort(); local.controller = new AbortController();
    panel.hidden = !project;
    if (!project) return;
    try {
      const view = await api(`/api/projects/${project.id}/publishing`, { signal: local.controller.signal });
      if (epoch === local.epoch && getProject()?.id === project.id) draw(view);
    } catch (error) {
      if (error.name !== 'AbortError' && epoch === local.epoch) {
        $('[data-role="badge"]').textContent = 'unavailable';
        $('[data-role="cover-status"]').textContent = error.message || 'The publishing details could not be loaded.';
      }
    }
  }

  $('#cover-text').addEventListener('input', () => { local.textTouched = true; });
  $('#make-covers').onclick = async () => {
    const project = getProject(); if (!project) return;
    const text = $('#cover-text').value.trim();
    try {
      const result = await runBusy($('#make-covers'), 'Making covers…', () => api(`/api/projects/${project.id}/covers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text || null }) }));
      local.textTouched = false;
      onSaved(result);
      await refresh();
    } catch (error) { $('[data-role="cover-status"]').textContent = error.message; }
  };
  $('#export-publish-pack').onclick = async () => {
    const project = getProject(); if (!project) return;
    try {
      const result = await runBusy($('#export-publish-pack'), 'Writing the pack…', () => api(`/api/projects/${project.id}/publish-pack`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
      onSaved(result);
      await refresh();
    } catch (error) { $('[data-role="pack-status"]').textContent = error.message; }
  };
  return { refresh, destroy() { local.epoch++; local.controller?.abort(); panel.remove(); } };
}
