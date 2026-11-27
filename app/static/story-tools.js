// Channel formats, one painting → a series, and hook variants. Each tool says
// what it costs (an AI request or none) and never approves anything itself.
export function mountStoryTools(host, { api, getProject, runBusy, onSaved }) {
  const panel = document.createElement('section');
  panel.className = 'panel story-tools'; panel.id = 'story-tools'; panel.hidden = true;
  panel.innerHTML = `<div class="section-heading"><div><h2>Formats, series and variants</h2></div><p>Shape the next story, plan several clips from this painting, or test another hook on the approved script.</p></div>
    <section class="story-tool"><h3>Channel format</h3>
      <p class="hint">A format shapes the hook family, indicators, captions, ending and cover of the next brief. It never asks for anything the sources do not support.</p>
      <div class="settings-grid"><label>Format<select id="channel-format-select"></select></label></div>
      <label class="checkbox"><input type="checkbox" id="channel-format-presentation" checked /> Also apply the format's indicators and ending</label>
      <p class="hint" data-role="format-status"></p>
      <div class="action-row"><button type="button" id="save-channel-format" class="secondary-btn">Use this format</button></div>
    </section>
    <section class="story-tool"><h3>One painting, a series</h3>
      <p class="hint">Plans 2–4 short clips from the same research, each with its own question, first frame and hook family. One AI request; the image is not sent again. Each episode becomes its own project.</p>
      <div class="settings-grid"><label>Episodes<select id="series-count"><option value="2">2</option><option value="3" selected>3</option><option value="4">4</option></select></label></div>
      <div class="action-row"><button type="button" id="plan-series" class="secondary-btn">Plan the series (AI request)</button></div>
      <ol class="readiness-list" data-role="episodes"></ol>
      <div data-role="series-actions" hidden><div class="settings-grid"><label>After creating the episodes<select id="series-queue">
          <option value="guided">Prepare research, brief and script (voice recorded outside Studio, e.g. ElevenLabs)</option>
          <option value="auto-draft">AutoDraft preview with the MyVoice voice</option><option value="none">Only create the projects</option></select></label></div>
        <label class="checkbox"><input type="checkbox" id="series-shorts" checked /> Use the Shorts preset for AutoDraft previews</label>
        <div class="action-row"><button type="button" id="create-series" class="secondary-btn">Create the episode projects</button></div></div>
      <p class="hint" data-role="series-status"></p>
    </section>
    <section class="story-tool"><h3>Hook variants</h3>
      <p class="hint">Draft previews that change only the hook, its first frame and optionally the headline, using the brief's other hooks. No AI request: only the new hook is recorded, and the rest of the approved voice is reused sample for sample. Compare variants only with real results imported in Experiments.</p>
      <p class="hint" data-role="variant-source"></p>
      <ul class="readiness-list" data-role="variant-candidates"></ul>
      <div class="action-row"><button type="button" id="create-hook-variants" class="secondary-btn">Create variant previews</button></div>
      <ul class="readiness-list" data-role="variant-runs"></ul>
      <p class="hint" data-role="variant-status"></p>
    </section>`;
  host.append(panel);
  const $ = (selector) => panel.querySelector(selector);
  const local = { epoch: 0, controller: null, formats: null, variants: null, queueChosen: false };
  const node = (tag, text, parent, className) => { const el = document.createElement(tag); if (text != null) el.textContent = text; if (className) el.className = className; parent?.append(el); return el; };
  const safely = (action) => () => action().catch(() => {});

  function drawFormats(data) {
    local.formats = data;
    const select = $('#channel-format-select'); select.replaceChildren();
    const options = [['off', 'No format'], ['rotate', 'Rotate formats (least recently used)'], ...data.formats.map((format) => [format.id, `${format.name}${format.availability.available ? '' : ' (not available)'}`])];
    for (const [value, label] of options) { const option = node('option', label, select); option.value = value; }
    select.value = data.selected?.mode === 'fixed' ? data.selected.format_id : data.selected?.mode === 'rotate' ? 'rotate' : 'off';
    describeFormat();
  }
  function describeFormat() {
    const value = $('#channel-format-select').value, format = local.formats?.formats.find((item) => item.id === value), saved = local.formats?.selected;
    const current = saved?.format_id ? local.formats.formats.find((item) => item.id === saved.format_id)?.name : null;
    $('#save-channel-format').disabled = Boolean(format && !format.availability.available);
    $('[data-role="format-status"]').textContent = format ? `${format.summary} ${format.availability.reason || ''}`
      : value === 'rotate' ? 'Picks the available format used least recently by your other projects.' : current ? `Saved: ${current}.` : 'The brief is written freely.';
  }
  function drawSeries(project) {
    const plan = project.series_plan, list = $('[data-role="episodes"]'); list.replaceChildren();
    $('[data-role="series-actions"]').hidden = !plan;
    // A project voiced outside Studio prepares the episodes' scripts; one voiced by MyVoice can render previews.
    if (!local.queueChosen) $('#series-queue').value = project.voice_manifest ? 'auto-draft' : 'guided';
    $('#series-shorts').disabled = $('#series-queue').value !== 'auto-draft';
    $('#plan-series').disabled = Boolean(project.series?.parent_id);
    $('[data-role="series-status"]').textContent = project.series?.parent_id ? `This project is episode ${project.series.episode_id} of a series; plan series from the original project.` : plan ? `Planned with ${plan.provider || 'AI'} · ${plan.episodes.length} episodes.` : '';
    for (const episode of plan?.episodes || []) {
      const item = node('li', null, list, 'readiness-info');
      node('strong', `${episode.working_title} · ${episode.seconds} s`, item);
      node('span', ` — ${episode.central_question} (${episode.hook_family.replace('_', ' ')}, opens on ${episode.opening_region_id})${episode.child_project_id ? ' · project created' : ''}`, item);
    }
  }
  function drawVariants(data) {
    local.variants = data;
    for (const audio of panel.querySelectorAll('[data-role="variant-candidates"] audio')) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    const list = $('[data-role="variant-candidates"]'), runs = $('[data-role="variant-runs"]'); list.replaceChildren(); runs.replaceChildren();
    const blocked = data.blocking?.length, uploaded = data.voice_source === 'uploaded', project = getProject();
    const shortPause = data.control?.splice && !data.control.splice.clean_pause;
    $('[data-role="variant-source"]').textContent = uploaded
      ? 'Your approved voice was uploaded, so each variant needs its hook recorded with the same voice and settings (in ElevenLabs, for example): copy the hook, record only that sentence and upload it here.'
      : 'MyVoice speaks the new hook with the approved seed and speed; you can also upload your own recording of a hook instead.';
    $('[data-role="variant-status"]').textContent = blocked ? data.blocking[0] : shortPause
      ? (uploaded ? 'The pause after the approved hook is too short for a clean join, so uploaded hooks cannot be used with this voice.' : 'The pause after the approved hook is short, so variants will be spoken in full with the same voice settings.') : '';
    for (const candidate of data.candidates || []) {
      const usable = !blocked && !candidate.issues.length, ready = !uploaded || Boolean(candidate.recording);
      const item = node('li', null, list, `${candidate.issues.length ? 'readiness-warning' : 'readiness-info'} variant-candidate`);
      const label = node('label', null, item, 'checkbox'), box = node('input', null, label); box.type = 'checkbox'; box.value = candidate.hook_id;
      box.disabled = !usable || !ready || Boolean(uploaded && shortPause);
      node('span', ` ${candidate.text} (${candidate.family.replace('_', ' ')})`, label);
      if (candidate.issues.length) { node('span', ` ${candidate.issues[0]}`, item, 'hint'); continue; }
      const tools = node('div', null, item, 'variant-tools');
      const copy = node('button', 'Copy hook text', tools, 'secondary-btn'); copy.type = 'button';
      copy.onclick = () => navigator.clipboard.writeText(candidate.text).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy hook text'; }, 1500); }, () => { copy.textContent = 'Copy failed'; });
      // A real file input, visually hidden but focusable, inside a label styled as a button.
      const pick = node('label', candidate.recording ? 'Replace hook recording' : 'Upload hook recording', tools, 'file-btn');
      const file = node('input', null, pick); file.type = 'file'; file.accept = (data.recording_rules?.extensions || ['.mp3', '.wav']).join(',');
      file.dataset.recording = candidate.hook_id; file.setAttribute('aria-label', `Recording of hook ${candidate.hook_id}`);
      if (candidate.recording) {
        node('span', `Recording: ${Number(candidate.recording.duration_seconds).toFixed(1)} s`, tools, 'hint');
        const audio = node('audio', null, tools); audio.controls = true; audio.preload = 'none';
        audio.src = `/api/projects/${project.id}/files/${encodeURIComponent(candidate.recording.filename)}`;
      } else if (uploaded) node('span', "Record only this sentence, then upload it.", tools, 'hint');
      const input = node('input', null, item); input.dataset.headline = candidate.hook_id; input.maxLength = 48; input.placeholder = 'Optional headline for this variant';
    }
    if (!(data.candidates || []).length) node('li', 'Prepare a story brief to get alternative hooks.', list, 'readiness-info');
    for (const run of data.runs || []) node('li', `${run.hook_id}: ${run.state.replace(/_/g, ' ')}${run.error ? ` — ${run.error}` : ''}`, runs, run.state === 'failed' ? 'readiness-warning' : 'readiness-info');
    $('#create-hook-variants').disabled = Boolean(blocked);
  }

  async function refresh() {
    const project = getProject(), epoch = ++local.epoch; local.controller?.abort();
    panel.hidden = !project?.analysis?.result?.regions?.length;
    if (panel.hidden) return;
    local.controller = new AbortController(); const signal = local.controller.signal;
    try {
      const [formats, variants] = await Promise.all([api(`/api/projects/${project.id}/story/formats`, { signal }), api(`/api/projects/${project.id}/hook-variants`, { signal })]);
      if (epoch !== local.epoch || getProject()?.id !== project.id) return;
      drawFormats(formats); drawSeries(project); drawVariants(variants);
    } catch (error) { if (error.name !== 'AbortError' && epoch === local.epoch) $('[data-role="format-status"]').textContent = error.message || 'The story tools could not be loaded.'; }
  }

  $('#channel-format-select').addEventListener('change', describeFormat);
  $('#series-queue').addEventListener('change', () => { local.queueChosen = true; $('#series-shorts').disabled = $('#series-queue').value !== 'auto-draft'; });
  $('[data-role="variant-candidates"]').addEventListener('change', (event) => {
    const input = event.target; if (!input.matches?.('input[type="file"][data-recording]') || !input.files?.[0]) return;
    const project = getProject(), form = new FormData(), status = $('[data-role="variant-status"]'); form.append('file', input.files[0]);
    for (const control of panel.querySelectorAll('[data-role="variant-candidates"] input, #create-hook-variants')) control.disabled = true;
    status.textContent = 'Uploading and checking the hook recording…';
    api(`/api/projects/${project.id}/hook-variants/${encodeURIComponent(input.dataset.recording)}/recording`, { method: 'POST', body: form })
      .then(async (result) => {
        if (getProject()?.id !== project.id) return;
        onSaved(result.project); await refresh();
        status.textContent = `Hook recording saved (${Number(result.recording.duration_seconds).toFixed(1)} s). Select the hook and create the variant preview.`;
      })
      .catch(async (error) => { if (getProject()?.id !== project.id) return; await refresh(); status.textContent = error.message || 'The recording could not be uploaded.'; });
  });
  $('#save-channel-format').onclick = safely(() => runBusy($('#save-channel-format'), 'Saving the format…', async () => {
    const value = $('#channel-format-select').value, project = getProject();
    const body = value === 'off' ? { mode: 'off' } : value === 'rotate' ? { mode: 'rotate', apply_presentation: $('#channel-format-presentation').checked }
      : { mode: 'fixed', format_id: value, apply_presentation: $('#channel-format-presentation').checked };
    const result = await api(`/api/projects/${project.id}/story/format`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    onSaved(result.project); await refresh(); $('[data-role="format-status"]').textContent = result.note;
  }));
  $('#plan-series').onclick = safely(() => runBusy($('#plan-series'), 'Planning the series…', async () => {
    const project = getProject();
    const result = await api(`/api/projects/${project.id}/series/plan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count: Number($('#series-count').value) }) });
    onSaved(result); drawSeries(result);
  }));
  $('#create-series').onclick = safely(() => runBusy($('#create-series'), 'Creating the episode projects…', async () => {
    const project = getProject();
    const result = await api(`/api/projects/${project.id}/series/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_id: project.series_plan.plan_id, queue: $('#series-queue').value, shorts: $('#series-queue').value === 'auto-draft' && $('#series-shorts').checked }) });
    onSaved(result.project); drawSeries(result.project);
    const queuedKind = $('#series-queue').value === 'guided' ? 'story and script runs' : 'AutoDraft previews';
    $('[data-role="series-status"]').textContent = `${result.children.length} episode projects ready${result.queued.length ? `, ${result.queued.filter((item) => !item.error).length} ${queuedKind} queued` : ''}. ${result.note}`;
  }));
  $('#create-hook-variants').onclick = safely(() => runBusy($('#create-hook-variants'), 'Queueing variant previews…', async () => {
    const project = getProject(), ids = [...panel.querySelectorAll('[data-role="variant-candidates"] input[type="checkbox"]:checked')].map((box) => box.value);
    if (!ids.length) throw new Error('Choose at least one alternative hook.');
    const headlines = Object.fromEntries([...panel.querySelectorAll('[data-headline]')].filter((input) => ids.includes(input.dataset.headline) && input.value.trim()).map((input) => [input.dataset.headline, input.value.trim()]));
    const result = await api(`/api/projects/${project.id}/hook-variants`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hook_ids: ids, headlines, set_id: crypto.randomUUID(), shorts: Boolean(project.presentation?.shorts?.enabled) }) });
    onSaved(result.project); await refresh();
    $('[data-role="variant-status"]').textContent = `${result.runs.length} variant preview${result.runs.length === 1 ? '' : 's'} queued. Review each one in Production runs; none is approved automatically.`;
  }));
  return { refresh, destroy() { local.epoch++; local.controller?.abort(); panel.remove(); } };
}
