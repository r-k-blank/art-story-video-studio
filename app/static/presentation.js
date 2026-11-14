export function mountPresentation(host, { api, getProject, onSaved, onError = () => {} }) {
  const panel = document.createElement('details'); panel.className = 'presentation-settings'; panel.hidden = true;
  panel.innerHTML = `<summary>Presentation &amp; sound</summary><p class="hint">Save these choices to update the preview and export together. Changes to the mix never regenerate the voice.</p>
    <div class="settings-grid"><label>Ending<select data-field="ending-mode"><option value="art_minds">Art Minds · 3 seconds</option><option value="signature">Discreet signature over the artwork</option><option value="loop">Return to the opening after the voice</option><option value="none">No added ending</option></select></label>
    <label>Signature / return duration (seconds)<input data-field="ending-duration" type="number" min="1" max="3" step="0.1" value="1.5" /></label><label>Channel signature<input data-field="channel" maxlength="60" value="ART MINDS" /></label>
    <label>Caption safe zone<select data-field="safe-zone"><option value="legacy">Existing layout</option><option value="shorts">Portrait with platform controls</option><option value="clean">Clean frame</option><option value="custom">Custom insets</option></select></label>
    <label>Top inset (%)<input data-field="top" type="number" min="4" max="30" step="1" value="14" /></label><label>Bottom inset (%)<input data-field="bottom" type="number" min="4" max="35" step="1" value="20" /></label><label>Side inset (%)<input data-field="sides" type="number" min="2" max="20" step="1" value="10" /></label>
    <label>Optional keyword overlays<input data-field="keywords" maxlength="80" placeholder="Exact spoken words, separated by commas" /></label></div>
    <p class="hint">Safe-zone presets are editable starting points, not guarantees about every platform screen. Captions retain every word. Optional keywords are limited to one per 20 seconds and three per clip.</p>
    <div class="settings-grid"><label>Voice level<select data-field="voice-policy"><option value="preserve-master">Preserve the adopted master's level</option><option value="measured-gain">Apply a small measured gain</option></select></label><label>Requested level (LUFS)<input data-field="target-lufs" type="number" min="-20" max="-14" step="1" value="-16" /></label><label>Background music gain<input data-field="music-gain" type="number" min="0" max="0.2" step="0.01" value="0.12" /></label></div>
    <label class="checkbox"><input data-field="music-ending" type="checkbox" checked /> Continue quiet music into the added ending</label><label class="checkbox"><input data-field="voice-heard" type="checkbox" /> I listened to the voice by itself</label><label class="checkbox"><input data-field="silent-reviewed" type="checkbox" /> I reviewed the visual edit without sound</label>
    <details data-role="music-permission"><summary>Music permission and attribution</summary><p data-role="music-file" class="hint"></p><label class="checkbox"><input data-field="record-music" type="checkbox" /> Update permission details for the selected music file</label><label class="checkbox"><input data-field="music-rights" type="checkbox" /> I have permission to use this music</label><label>Source link<input data-field="music-source" type="url" maxlength="2048" /></label><label>License / permission note<textarea data-field="music-license" maxlength="1000" rows="2"></textarea></label><label>Attribution<textarea data-field="music-attribution" maxlength="1000" rows="2"></textarea></label></details>
    <details><summary>Optional musical accents</summary><p class="hint">Use at most two quiet tones or transitions at the payoff. Do not add sounds that imply the painting was filmed being made.</p><div data-role="accents"></div><button type="button" data-action="add-accent">Add a payoff accent</button>
      <details><summary>Add a permitted local sound file</summary><label>Short musical asset<input data-field="asset-file" type="file" accept="audio/*" /></label><label class="checkbox"><input data-field="asset-rights" type="checkbox" /> I have permission to use this sound asset</label><label>Source link<input data-field="asset-source" type="url" maxlength="2048" /></label><label>License / permission note<textarea data-field="asset-license" maxlength="1000" rows="2"></textarea></label><label>Attribution<textarea data-field="asset-attribution" maxlength="1000" rows="2"></textarea></label><button type="button" data-action="upload">Add sound asset</button></details></details>
    <div class="action-row"><button type="button" data-action="save">Save presentation choices</button><button type="button" data-action="refresh">Reload saved choices</button></div><p data-role="status" class="hint" role="status"></p>`;
  host.append(panel); const $ = selector => panel.querySelector(selector), local = { id: null, epoch: 0, controller: null, assets: [], saved: null, loading: false };
  const field = name => $(`[data-field="${name}"]`), status = text => { $('[data-role="status"]').textContent = text; };
  const node = (tag, text, parent) => { const el = document.createElement(tag); if (text != null) el.textContent = text; parent?.append(el); return el; };
  const label = (title, element, parent) => { const el = node('label', title, parent); el.append(element); return element; };
  const key = id => `art-story-presentation:${id}`;
  const fail = error => { if (error.name !== 'AbortError') { status(error.message || 'The presentation choices could not be saved.'); onError(error); } };
  function read() {
    const preset = field('safe-zone').value;
    const body = { ending: { mode: field('ending-mode').value, duration_seconds: Number(field('ending-duration').value), channel: field('channel').value },
      captions: { safe_zone: { preset, ...(preset === 'custom' ? { top: Number(field('top').value) / 100, bottom: Number(field('bottom').value) / 100, sides: Number(field('sides').value) / 100 } : {}) }, keywords: field('keywords').value.split(',').map(k => k.trim()).filter(Boolean) },
      sound: { voice_policy: field('voice-policy').value, target_lufs: Number(field('target-lufs').value), music_gain: Number(field('music-gain').value), music_during_ending: field('music-ending').checked, voice_auditioned: field('voice-heard').checked, silent_video_reviewed: field('silent-reviewed').checked },
      accents: [...$('[data-role="accents"]').children].map(row => ({ id: row.dataset.id, asset_id: row.querySelector('[data-accent="asset_id"]').value,
        start_seconds: Number(row.querySelector('[data-accent="start_seconds"]').value), source_start_seconds: Number(row.querySelector('[data-accent="source_start_seconds"]').value), duration_seconds: Number(row.querySelector('[data-accent="duration_seconds"]').value), gain_db: Number(row.querySelector('[data-accent="gain_db"]').value), kind: row.querySelector('[data-accent="kind"]').value, enabled: row.querySelector('[data-accent="enabled"]').checked })) };
    if (field('record-music').checked && getProject()?.music_filename) body.music_provenance = { rights_confirmed: field('music-rights').checked, source_url: field('music-source').value || null, license: field('music-license').value || null, attribution: field('music-attribution').value || null };
    return body;
  }
  function draft() { if (local.loading || !getProject()?.id) return; try { localStorage.setItem(key(getProject().id), JSON.stringify(read())); status('Unsaved presentation choices. Save to update the preview and export.'); } catch {} }
  function addAccent(value = {}) {
    if ($('[data-role="accents"]').children.length >= 2) return;
    const assets = local.assets.filter(a => a.role === 'accent' && a.rights_confirmed === true);
    if (!assets.length) { status('Add a permitted local musical asset before scheduling an accent.'); return; }
    const row = node('article', null, $('[data-role="accents"]')); row.className = 'result-card settings-grid'; row.dataset.id = value.id || crypto.randomUUID();
    const select = node('select'); select.dataset.accent = 'asset_id'; for (const asset of assets) { const item = node('option', asset.title, select); item.value = asset.id; } select.value = value.asset_id || assets[0].id; label('Musical asset', select, row);
    const audio = node('audio', null, row); audio.controls = true; audio.preload = 'metadata'; const setAudio = () => { audio.src = `/api/projects/${getProject().id}/presentation/assets/${select.value}/audio`; }; setAudio(); select.onchange = setAudio;
    for (const [name, title, initial, min, max, step] of [['start_seconds', 'Payoff time (seconds)', Math.round(Number(getProject()?.audio_duration || getProject()?.requested_seconds || 60) * .8 * 10) / 10, 0, 600, .1], ['source_start_seconds', 'Source excerpt begins (seconds)', 0, 0, 30, .1], ['duration_seconds', 'Accent length (seconds)', 1, .15, 1.5, .05], ['gain_db', 'Accent gain (dB)', -18, -30, -9, 1]]) {
      const input = node('input'); input.type = 'number'; input.dataset.accent = name; input.value = value[name] ?? initial; input.min = min; input.max = max; input.step = step; label(title, input, row);
    }
    const kind = node('select'); kind.dataset.accent = 'kind'; for (const [id, title] of [['musical-tone', 'Musical tone'], ['soft-transition', 'Soft transition']]) { const item = node('option', title, kind); item.value = id; } kind.value = value.kind || 'musical-tone'; label('Sound character', kind, row);
    const enabled = node('input'); enabled.type = 'checkbox'; enabled.dataset.accent = 'enabled'; enabled.checked = value.enabled !== false; label('Use this accent', enabled, row).parentElement.className = 'checkbox';
    const remove = node('button', 'Remove accent', row); remove.type = 'button'; remove.onclick = () => { audio.pause(); row.remove(); draft(); };
  }
  function draw(settings) {
    local.loading = true; local.assets = settings.assets || [];
    const ending = settings.ending || {}, captions = settings.captions || {}, safe = captions.safe_zone || {}, sound = settings.sound || {};
    for (const [name, value] of Object.entries({ 'ending-mode': ending.mode || 'art_minds', 'ending-duration': ending.duration_seconds || 1.5, channel: ending.channel || 'ART MINDS', 'safe-zone': safe.preset || 'legacy', top: (safe.top ?? .14) * 100, bottom: (safe.bottom ?? .2) * 100, sides: (safe.sides ?? .1) * 100, keywords: (captions.keywords || []).join(', '), 'voice-policy': sound.voice_policy || 'preserve-master', 'target-lufs': sound.target_lufs ?? -16, 'music-gain': sound.music_gain ?? .12 })) field(name).value = value;
    for (const [name, value] of Object.entries({ 'music-ending': sound.music_during_ending !== false, 'voice-heard': sound.voice_auditioned === true, 'silent-reviewed': sound.silent_video_reviewed === true })) field(name).checked = value;
    const music = local.assets.find(a => a.role === 'music' && a.filename === getProject()?.music_filename), notes = settings.music_provenance || music || {};
    field('record-music').checked = Boolean(settings.music_provenance); field('music-rights').checked = notes.rights_confirmed === true;
    field('music-source').value = notes.source_url || ''; field('music-license').value = notes.license || ''; field('music-attribution').value = notes.attribution || '';
    $('[data-role="music-permission"]').hidden = !getProject()?.music_filename;
    $('[data-role="music-file"]').textContent = getProject()?.music_filename ? `${getProject().music_source_name || getProject().music_filename} · ${music ? 'Permission details recorded for saved file bytes.' : 'Permission details not recorded.'}` : '';
    for (const audio of $('[data-role="accents"]').querySelectorAll('audio')) audio.pause(); $('[data-role="accents"]').replaceChildren();
    for (const accent of settings.accents || []) addAccent(accent);
    local.loading = false;
  }
  async function refresh({ discardDraft = false } = {}) {
    const project = getProject(); panel.hidden = !project; const epoch = ++local.epoch; local.controller?.abort(); local.controller = new AbortController();
    if (!project) return; local.id = project.id;
    try {
      const saved = await api(`/api/projects/${project.id}/presentation`, { signal: local.controller.signal }); if (getProject()?.id !== project.id || epoch !== local.epoch) return;
      local.saved = saved; if (discardDraft) localStorage.removeItem(key(project.id)); let restored = null;
      try { restored = JSON.parse(localStorage.getItem(key(project.id)) || 'null'); } catch {}
      draw(restored ? { ...saved, ...restored } : saved); status(restored ? 'Unsaved presentation choices restored. Review and save them.' : 'Saved presentation choices. Voice and visual review flags apply only to the media they were recorded with.');
    } catch (error) { if (getProject()?.id === project.id && epoch === local.epoch) fail(error); }
  }
  panel.addEventListener('input', draft); panel.addEventListener('change', draft);
  $('[data-action="add-accent"]').onclick = () => { addAccent(); draft(); };
  $('[data-action="refresh"]').onclick = () => refresh({ discardDraft: true });
  $('[data-action="save"]').onclick = async event => {
    const button = event.currentTarget, id = getProject()?.id, epoch = local.epoch; button.disabled = true;
    try { const p = await api(`/api/projects/${id}/presentation`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(read()) }); localStorage.removeItem(key(id)); if (id === getProject()?.id && epoch === local.epoch) { onSaved(p); status('Presentation choices saved. The voice master was preserved.'); } }
    catch (error) { if (id === getProject()?.id) fail(error); } finally { button.disabled = false; }
  };
  $('[data-action="upload"]').onclick = async event => {
    const button = event.currentTarget, id = getProject()?.id, epoch = local.epoch; button.disabled = true;
    try {
      const file = field('asset-file').files[0]; if (!file) throw Error('Choose a local musical sound file.'); if (!field('asset-rights').checked) throw Error('Confirm permission before adding this sound asset.');
      const body = new FormData(); body.append('file', file); body.append('rights_confirmed', 'true'); body.append('source_url', field('asset-source').value); body.append('license', field('asset-license').value); body.append('attribution', field('asset-attribution').value);
      const result = await api(`/api/projects/${id}/presentation/assets`, { method: 'POST', body }); if (getProject()?.id === id && epoch === local.epoch) { onSaved(result.project); await refresh(); status('Permitted musical asset saved. Schedule a short excerpt at the payoff if needed.'); }
    } catch (error) { if (getProject()?.id === id) fail(error); } finally { button.disabled = false; }
  };
  return { refresh, settings: read, destroy() { local.epoch++; local.controller?.abort(); for (const audio of panel.querySelectorAll('audio')) { audio.pause(); audio.removeAttribute('src'); audio.load(); } panel.remove(); } };
}
