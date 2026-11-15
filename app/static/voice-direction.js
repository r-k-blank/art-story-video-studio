export function mountVoiceDirection(host, { api, getProject, getVoiceState = () => ({}), onChange = () => {}, onError = () => {} }) {
  const panel = document.createElement('section'); panel.className = 'voice-direction'; panel.hidden = true;
  panel.innerHTML = `<h3>Voice style &amp; listening comparison</h3><div class="settings-grid">
    <label>Style<select data-field="profile"><option value="joseff_documentary_v1">Joseff documentary</option><option value="documentary_v1">Documentary</option><option value="calm_v1">Calm baseline · IndexTTS</option></select></label>
    <label>Intensity<select data-field="intensity"><option value="calm" selected>Calm · native delivery</option><option value="restrained">Restrained accents</option><option value="clear">Clear accents</option></select></label>
    <label>Narration pace<input data-field="global-speed" type="number" min="0.9" max="1.1" step="0.01" value="1.00" /></label>
    <label>Pause between story passages<select data-field="pause-ms"><option value="200" selected>Natural · 200 ms</option><option value="280">Clearer · 280 ms</option><option value="360">Long · 360 ms</option></select></label></div>
    <p class="hint">Joseff starts with the MyVoice IndexTTS calm preset at its native 1.00× pace and 200 ms passage pause. Choose an explicit story intensity to add emotional accents; calm is the default. Sentence wording and punctuation stay unchanged. Listen to a new take before adopting it. CosyVoice has no calm preset in the approved catalog.</p>
    <p data-role="direction" class="hint"></p><details><summary>Advanced passage choices</summary><p class="hint">Keep one engine per clip. Anger is available only as an explicit performed emotion; names of historical conflicts do not request anger.</p><div data-role="passages"></div></details>
    <details><summary>Compare calm and directed takes</summary><p class="hint">Prepare two takes of the same text, reference and engine. Choose a calm IndexTTS baseline and a narrative take. Listen to the randomly labelled samples before rating identity, clarity, naturalness, continuity and emotional fit.</p>
      <div class="settings-grid"><label>Calm baseline<select data-field="baseline"></select></label><label>Directed take<select data-field="directed"></select></label></div>
      <button type="button" data-action="create">Prepare blind listening comparison</button><button type="button" data-action="refresh">Refresh voice history</button>
      <div data-role="sessions"></div><div data-role="comparison"></div></details><p data-role="status" class="hint" role="status"></p>`;
  host.append(panel);
  const $ = query => panel.querySelector(query), local = { epoch: 0, projectId: null, controller: null, overrides: new Map(), text: null, planId: null, session: null, sessions: [] };
  const status = text => { $('[data-role="status"]').textContent = text; };
  const node = (tag, text, parent) => { const result = document.createElement(tag); if (text != null) result.textContent = text; parent?.append(result); return result; };
  const fill = (select, rows) => { const previous = select.value; select.replaceChildren(); node('option', 'Choose a saved take', select).value = ''; for (const row of rows) { node('option', `${new Date(row.created_at).toLocaleString()} · ${row.duration_seconds.toFixed(1)} s${row.adopted ? ' · current' : ''}`, select).value = row.take_id; } if (rows.some(row => row.take_id === previous)) select.value = previous; };
  const prefix = () => `/api/projects/${getProject()?.id}/voice`;
  const post = (url, value) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const fail = error => { if (error.name !== 'AbortError') { status(error.message || 'The voice comparison could not be saved.'); onError(error); } };
  const change = () => onChange(settings());
  function settings() {
    return { profile_id: $('[data-field="profile"]').value, intensity: $('[data-field="intensity"]').value,
      speed: Number($('[data-field="global-speed"]').value), pause_ms: Number($('[data-field="pause-ms"]').value),
      overrides: getProject()?.package?.script === local.text ? [...local.overrides.values()] : [] };
  }
  function drawPlan(record) {
    const target = $('[data-role="passages"]'); target.replaceChildren();
    if (!record?.plan?.paragraphs?.length) { node('p', 'Prepare a voice plan to inspect its native passages.', target); return; }
    if (local.planId !== record.plan_id || local.text !== getProject()?.package?.script) {
      local.overrides.clear(); local.planId = record.plan_id; local.text = getProject()?.package?.script;
      if (record.direction) { $('[data-field="profile"]').value = record.direction.profile_id; $('[data-field="intensity"]').value = record.direction.intensity; }
      $('[data-field="global-speed"]').value = String(record.pace?.speed ?? record.direction?.speed ?? 1);
      $('[data-field="pause-ms"]').value = String(record.pace?.pause_ms ?? record.direction?.pause_ms ?? 200);
    }
    $('[data-role="direction"]').textContent = record.direction ? `${record.direction.story_alignment === 'exact' ? 'Exact narrative beats' : 'Stable baseline; narrative beats unavailable'} · ${record.direction.intensity} · ${(record.pace?.speed ?? record.direction.speed ?? 1).toFixed(2)}× pace · ${record.pace?.pause_ms ?? record.direction.pause_ms ?? 200} ms between passages · human listening comparison pending unless recorded below.` : 'Native manual or suggested plan. Choose Narrative in the plan mode for documentary direction.';
    const index = [['index_calm', 'Calm'], ['index_tense_subtle', 'Subtle tension'], ['index_tense_clear', 'Clear tension']], cosy = [['cosy_tense_subtle', 'Restrained tension'], ['cosy_angry', 'Performed anger']];
    for (const row of record.plan.paragraphs) {
      const box = node('div', null, target); box.className = 'voice-passage'; node('p', row.display_text || row.text, box);
      const label = node('label', 'Native delivery ', box), select = node('select', null, label), choices = row.engine === 'indextts' ? index : cosy;
      for (const [value, title] of choices) node('option', title, select).value = value;
      select.value = local.overrides.get(row.id)?.preset || row.preset;
      const paceLabel = node('label', 'Pace (0.90–1.10×) ', box), pace = node('input', null, paceLabel); pace.type = 'number'; pace.min = '0.9'; pace.max = '1.1'; pace.step = '0.01'; pace.value = String(local.overrides.get(row.id)?.speed || row.speed || 1);
      const angerLabel = node('label', null, box); angerLabel.className = 'checkbox'; const anger = node('input', null, angerLabel); anger.type = 'checkbox'; angerLabel.append(document.createTextNode(' I intend performed anger and will compare it separately.')); angerLabel.hidden = select.value !== 'cosy_angry';
      const update = () => { angerLabel.hidden = select.value !== 'cosy_angry'; local.overrides.set(row.id, { paragraph_id: row.id, preset: select.value, speed: Number(pace.value), ...(select.value === 'cosy_angry' ? { performed_anger: anger.checked } : {}) }); change(); };
      select.addEventListener('change', update); anger.addEventListener('change', update); pace.addEventListener('change', update);
    }
  }
  function drawSession(session) {
    local.session = session; const target = $('[data-role="comparison"]'); target.replaceChildren();
    if (!session) return;
    node('h4', session.review ? 'Recorded human listening review' : 'Listen before choosing', target);
    node('p', session.note, target).className = 'hint';
    if (session.stale) node('p', 'Historical comparison: the current text or selected voice changed.', target).className = 'warning';
    for (const confound of session.confounds || []) node('p', confound, target).className = 'hint';
    const keys = [['identity', 'Voice identity'], ['intelligibility', 'Clarity of words'], ['naturalness', 'Naturalness'], ['continuity', 'Continuity between passages'], ['emotional_fit', 'Fit to the story']];
    for (const slot of ['a', 'b']) {
      const box = node('fieldset', null, target); node('legend', `Sample ${slot.toUpperCase()}`, box);
      const audio = node('audio', null, box); audio.controls = true; audio.preload = 'none'; audio.src = session.audio[slot];
      const confirmLabel = node('label', null, box); confirmLabel.className = 'checkbox'; const confirm = node('input', null, confirmLabel); confirm.type = 'checkbox'; confirm.dataset.listened = slot; confirm.disabled = true; confirmLabel.append(document.createTextNode(` I listened to the complete sample ${slot.toUpperCase()}.`)); audio.addEventListener('ended', () => { confirm.disabled = !!session.review; });
      for (const [key, title] of keys) { const label = node('label', title, box), select = node('select', null, label); select.dataset.rating = `${slot}:${key}`; node('option', 'Choose 1–5', select).value = ''; for (let score = 1; score <= 5; score++) node('option', String(score), select).value = String(score); if (session.review) { select.value = session.review[`ratings_${slot}`][key]; select.disabled = true; } }
    }
    if (session.review) { node('p', `Calm baseline: sample ${session.revealed.baseline_slot.toUpperCase()}. Directed: sample ${session.revealed.directed_slot.toUpperCase()}. ${session.review.accepted_for_profile ? 'Accepted for these audio masters and this reference only.' : 'Review recorded without profile approval.'}`, target); return; }
    const preferenceLabel = node('label', 'Listening preference ', target), preference = node('select', null, preferenceLabel); preference.dataset.preference = ''; for (const [value, title] of [['', 'Choose after listening'], ['a', 'Sample A'], ['b', 'Sample B'], ['no_preference', 'No preference']]) node('option', title, preference).value = value;
    const approvalLabel = node('label', null, target); approvalLabel.className = 'checkbox'; const approval = node('input', null, approvalLabel); approval.type = 'checkbox'; approval.dataset.approval = ''; approvalLabel.append(document.createTextNode(' Approve this contextual profile comparison only if identity, clarity, naturalness and continuity remain strong.'));
    const notesLabel = node('label', 'Listening notes ', target), notes = node('textarea', null, notesLabel); notes.maxLength = 2000; notes.dataset.notes = '';
    const save = node('button', 'Record human review', target); save.type = 'button'; save.disabled = session.stale;
    save.addEventListener('click', () => action(save, async () => {
      const projectId = getProject().id, request = { choice: preference.value, approve_profile: approval.checked, notes: notes.value };
      for (const slot of ['a', 'b']) { request[`auditioned_${slot}`] = $(`[data-listened="${slot}"]`).checked; request[`ratings_${slot}`] = {}; for (const [key] of keys) request[`ratings_${slot}`][key] = Number($(`[data-rating="${slot}:${key}"]`).value); }
      const response = await post(`${prefix()}/calibrations/${session.session_id}/review`, request); if (getProject()?.id !== projectId) return; drawSession(response.session); status('The human review was saved for these exact audio masters.');
    }));
  }
  function drawSessions(sessions) {
    const target = $('[data-role="sessions"]'); target.replaceChildren();
    if (!sessions.length) { node('p', 'No human listening comparison has been recorded.', target).className = 'hint'; drawSession(null); return; }
    const select = node('select', null, target); for (const session of sessions) node('option', `${new Date(session.created_at).toLocaleString()} · ${session.review ? 'human review recorded' : 'listening pending'}${session.stale ? ' · historical' : ''}`, select).value = session.session_id;
    if (local.session && sessions.some(item => item.session_id === local.session.session_id)) select.value = local.session.session_id;
    select.addEventListener('change', () => drawSession(sessions.find(item => item.session_id === select.value))); drawSession(sessions.find(item => item.session_id === select.value));
  }
  async function refresh() {
    const project = getProject(), projectId = project?.id, epoch = ++local.epoch; local.controller?.abort(); local.controller = new AbortController(); panel.hidden = !projectId;
    if (local.projectId !== projectId) { local.projectId = projectId; local.planId = null; local.text = null; local.overrides.clear(); local.session = null; $('[data-field="profile"]').value = 'joseff_documentary_v1'; $('[data-field="intensity"]').value = 'calm'; $('[data-field="global-speed"]').value = '1.00'; $('[data-field="pause-ms"]').value = '200'; }
    if (!projectId) { drawSession(null); return; }
    try {
      const [voice, comparisons] = await Promise.all([api(`${prefix()}/state`, { signal: local.controller.signal }), api(`${prefix()}/calibrations`, { signal: local.controller.signal })]);
      if (epoch !== local.epoch || getProject()?.id !== projectId) return;
      drawPlan(voice.plan || getVoiceState()?.plan); fill($('[data-field="baseline"]'), voice.takes || []); fill($('[data-field="directed"]'), voice.takes || []); local.sessions = comparisons.sessions; drawSessions(comparisons.sessions);
      status(comparisons.sessions.some(item => item.review) ? 'Listening history is available. Each review applies to its saved context.' : 'Perceived expression has not been approved by a human listening comparison.');
    } catch (error) { if (epoch === local.epoch && getProject()?.id === projectId) fail(error); }
  }
  async function action(button, task) { button.disabled = true; try { await task(); } catch (error) { fail(error); } finally { if (button.isConnected) button.disabled = false; } }
  for (const selector of ['[data-field="profile"]', '[data-field="intensity"]', '[data-field="global-speed"]', '[data-field="pause-ms"]']) $(selector).addEventListener('change', change);
  $('[data-action="refresh"]').addEventListener('click', () => refresh());
  $('[data-action="create"]').addEventListener('click', event => action(event.currentTarget, async () => {
    const projectId = getProject().id; const response = await post(`${prefix()}/calibrations`, { baseline_take_id: $('[data-field="baseline"]').value, directed_take_id: $('[data-field="directed"]').value, profile_id: $('[data-field="profile"]').value });
    if (getProject()?.id !== projectId) return; local.session = response.session; await refresh(); status('The two samples are randomly labelled. Listen completely, then record your ratings.');
  }));
  return { settings, refresh, destroy() { local.epoch++; local.controller?.abort(); for (const audio of panel.querySelectorAll('audio')) { audio.pause(); audio.removeAttribute('src'); audio.load(); } panel.remove(); } };
}
