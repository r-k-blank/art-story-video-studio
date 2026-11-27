// Visual indicators and split screens planned for the current camera and voice.
// The engine places them from the narration and verifies them against the real
// camera path; the editor can turn any of them off. No AI request is made.
const KIND_NAMES = { ring: 'Circle', trace: 'Outline', label: 'Label', loupe: 'Loupe', split: 'Split screen' };

export function mountVisualLayers(host, { api, getProject, runBusy, onSaved, onSeek = () => {} }) {
  const panel = document.createElement('details');
  panel.className = 'visual-layers'; panel.id = 'visual-layers'; panel.hidden = true;
  panel.innerHTML = `<summary>Visual indicators <span data-role="badge" class="readiness-badge"></span></summary>
    <p class="hint" data-role="status"></p>
    <ul class="readiness-list" data-role="layers"></ul>
    <details data-role="skipped-box"><summary>Skipped moments</summary><ul class="readiness-list" data-role="skipped"></ul></details>
    <div class="action-row"><button type="button" id="plan-visual-layers" class="secondary-btn">Plan indicators</button></div>`;
  host.append(panel);
  const $ = (selector) => panel.querySelector(selector);
  const local = { epoch: 0, controller: null, status: null };
  const time = (seconds) => `${Number(seconds).toFixed(1)} s`;

  async function setDisabled(id, off) {
    const project = getProject(), settings = local.status?.settings; if (!project || !settings) return;
    const disabled = new Set(settings.disabled || []); if (off) disabled.add(id); else disabled.delete(id);
    await runBusy($('#plan-visual-layers'), off ? 'Turning the indicator off…' : 'Turning the indicator on…', async () => {
      let saved = await api(`/api/projects/${project.id}/presentation`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visual: { ...settings, disabled: [...disabled] } }) });
      try { saved = (await api(`/api/projects/${project.id}/visual-layers/plan`, { method: 'POST' })).project; } catch { /* Planned again at export. */ }
      onSaved(saved); await refresh();
    });
  }

  function row(list, item, kind, text, toggle) {
    const entry = document.createElement('li'); entry.className = 'readiness-info'; entry.dataset.layerId = item.id || '';
    const seek = document.createElement('button'); seek.type = 'button'; seek.className = 'secondary-btn readiness-seek';
    seek.textContent = `Show ${time(item.start_seconds)}`; seek.onclick = () => onSeek(Number(item.start_seconds) + .45);
    const label = document.createElement('span'); label.textContent = `${KIND_NAMES[kind] || kind}: ${text}`;
    entry.append(seek, label);
    if (toggle) { const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary-btn'; button.textContent = toggle.text; button.onclick = toggle.run; entry.append(button); }
    list.append(entry);
  }

  function draw(status) {
    local.status = status;
    const { settings, layers, current } = status;
    const on = settings.indicators === 'auto' || settings.split_screen === 'auto';
    panel.hidden = !on;
    if (!on) return;
    const list = $('[data-role="layers"]'), skipped = $('[data-role="skipped"]');
    list.replaceChildren(); skipped.replaceChildren();
    const indicators = settings.indicators === 'auto' ? layers?.indicators || [] : [], splits = settings.split_screen === 'auto' ? layers?.splits || [] : [];
    const count = indicators.length + splits.length;
    $('[data-role="badge"]').textContent = !layers ? 'not planned' : !current ? 'out of date' : count ? `${count} planned` : 'none needed';
    $('[data-role="badge"]').dataset.state = layers && current ? 'ok' : 'warning';
    $('[data-role="status"]').textContent = !layers ? 'Not planned yet. They are planned automatically at export, or now with Plan indicators.'
      : !current ? 'The camera, voice or settings changed since these were planned. They are planned again at export, or now with Plan indicators.'
      : `${status.note} ${count ? '' : 'No sentence points at a detail clearly enough for an indicator.'}`;
    for (const item of [...indicators, ...splits.map((split) => ({ ...split, kind: 'split' }))].sort((a, b) => a.start_seconds - b.start_seconds)) {
      const text = item.kind === 'split' ? `${item.top.label || item.top.region_id} above, ${item.bottom.label || item.bottom.region_id} below — “${item.excerpt}”`
        : `${item.kind === 'label' ? `“${item.text}” beside ` : ''}${item.label_text || item.region_id} — “${item.excerpt}”`;
      row(list, item, item.kind, text, item.kind === 'split' ? null : { text: 'Turn off', run: () => setDisabled(item.id, true).catch(() => {}) });
    }
    if (!count) { const empty = document.createElement('li'); empty.className = 'readiness-ok'; empty.textContent = layers ? 'No indicator is planned for this edit.' : 'Nothing planned yet.'; list.append(empty); }
    const rejected = layers?.rejected || [];
    $('[data-role="skipped-box"]').hidden = !rejected.length;
    for (const item of rejected) row(skipped, item, item.kind, item.reason, item.id && (settings.disabled || []).includes(item.id) ? { text: 'Turn on', run: () => setDisabled(item.id, false).catch(() => {}) } : null);
  }

  async function refresh() {
    const project = getProject(), epoch = ++local.epoch; local.controller?.abort();
    if (!project) { panel.hidden = true; return; }
    local.controller = new AbortController();
    try {
      const status = await api(`/api/projects/${project.id}/visual-layers`, { signal: local.controller.signal });
      if (epoch === local.epoch && getProject()?.id === project.id) draw(status);
    } catch (error) { if (error.name !== 'AbortError' && epoch === local.epoch) { panel.hidden = true; } }
  }

  $('#plan-visual-layers').onclick = async (event) => {
    const project = getProject(); if (!project) return;
    try {
      await runBusy(event.currentTarget, 'Planning visual indicators…', async () => {
        const result = await api(`/api/projects/${project.id}/visual-layers/plan`, { method: 'POST' });
        onSaved(result.project); draw(result);
      });
    } catch (error) { $('[data-role="status"]').textContent = error.message || 'The indicators could not be planned.'; }
  };
  return { refresh, destroy() { local.epoch++; local.controller?.abort(); panel.remove(); } };
}
