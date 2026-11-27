// Leading silence: proposes a copy of the current voice that starts speaking
// at once. The copy is used only after the editor has listened to it.
export function mountVoiceLeadTrim(host, { api, getProject, runBusy, onSaved, realign = () => {} }) {
  const card = document.createElement('div');
  card.className = 'voice-lead-trim'; card.id = 'voice-lead-trim'; card.hidden = true;
  card.innerHTML = `<p class="hint" data-role="status" role="status"></p>
    <div class="action-row"><button type="button" id="prepare-lead-trim" class="secondary-btn" hidden>Trim leading silence</button></div>
    <div data-role="proposal" hidden>
      <audio id="lead-trim-preview" controls preload="metadata"></audio>
      <div class="action-row"><button type="button" id="adopt-lead-trim" class="primary" disabled>Use trimmed voice and align again</button>
      <span class="hint" data-role="audition">Listen to the start before using it.</span></div>
    </div>`;
  host.append(card);
  const $ = (selector) => card.querySelector(selector);
  const local = { epoch: 0, controller: null, view: null, heard: null };
  const seconds = (value) => `${Number(value).toFixed(2)} s`;

  function draw(view) {
    local.view = view;
    const proposal = view.proposal, applied = view.applied;
    card.hidden = !(view.needed || proposal || applied);
    const status = $('[data-role="status"]');
    if (proposal) status.textContent = `Prepared: ${seconds(proposal.trim_seconds)} removed; the first word now starts about ${seconds(proposal.first_word_seconds - proposal.trim_seconds)} in. The original voice is unchanged.`;
    else if (view.needed) status.textContent = `The voice starts at ${seconds(view.first_word_seconds)}. Short videos should start speaking within ${view.trigger_seconds} s. Studio can make a trimmed copy and keep ${Math.round(view.margin_seconds * 1000)} ms before the first word.`;
    else if (applied) status.textContent = `This voice is a trimmed copy: ${seconds(applied.trim_seconds)} of leading silence removed from the previous voice.`;
    $('#prepare-lead-trim').hidden = !view.needed || Boolean(proposal);
    $('[data-role="proposal"]').hidden = !proposal;
    const audio = $('#lead-trim-preview');
    if (proposal) {
      if (audio.getAttribute('data-src') !== proposal.audio_url) { audio.setAttribute('data-src', proposal.audio_url); audio.src = proposal.audio_url; }
    } else if (audio.getAttribute('data-src')) { audio.removeAttribute('data-src'); audio.removeAttribute('src'); audio.load(); }
    const heard = proposal && local.heard === proposal.sha256;
    $('#adopt-lead-trim').disabled = !heard;
    $('[data-role="audition"]').textContent = heard ? 'Heard. Using it replaces the current voice and aligns it again.' : 'Listen to the start before using it.';
  }

  async function refresh() {
    const project = getProject(); const epoch = ++local.epoch;
    local.controller?.abort(); local.controller = new AbortController();
    if (!project?.audio_filename) { card.hidden = true; return; }
    try {
      const view = await api(`/api/projects/${project.id}/voice/lead-trim`, { signal: local.controller.signal });
      if (epoch === local.epoch && getProject()?.id === project.id) draw(view);
    } catch (error) { if (error.name !== 'AbortError' && epoch === local.epoch) card.hidden = true; }
  }

  $('#lead-trim-preview').addEventListener('play', () => {
    if (local.view?.proposal) { local.heard = local.view.proposal.sha256; draw(local.view); }
  });
  $('#prepare-lead-trim').onclick = async () => {
    const project = getProject(); if (!project) return;
    try {
      const result = await runBusy($('#prepare-lead-trim'), 'Measuring the quiet opening…', () => api(`/api/projects/${project.id}/voice/lead-trim`, { method: 'POST' }));
      if (getProject()?.id === project.id) draw(result.lead_trim);
    } catch (_) { /* runBusy already reported the error. */ }
  };
  $('#adopt-lead-trim').onclick = async () => {
    const project = getProject(); if (!project || $('#adopt-lead-trim').disabled) return;
    try {
      const updated = await runBusy($('#adopt-lead-trim'), 'Using the trimmed voice…', () => api(`/api/projects/${project.id}/voice/lead-trim/adopt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ auditioned: true }) }));
      local.heard = null;
      onSaved(updated);
      realign();
    } catch (_) { /* runBusy already reported the error. */ }
  };
  return { refresh, destroy() { local.epoch++; local.controller?.abort(); card.remove(); } };
}
