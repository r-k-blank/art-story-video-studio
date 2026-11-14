export function mountVoiceRevisions(host, { api, getProject, getVoiceState, runAction, onSubmitted }) {
  const panel = document.createElement('details'); panel.innerHTML = `<summary>Revise a passage or rebase edited text</summary>
    <p class="hint">Revise the delivery of one unchanged native passage. Its inter-passage pause is retained. For text edits, first save the script and prepare a new plan, then create a new version. The source take stays available for audition and restoration.</p>
    <div class="settings-grid"><label>Passage<select data-field="paragraph"></select></label><label>Delivery<select data-field="preset"></select></label><label>Passage pace<input data-field="speed" type="number" min="0.9" max="1.1" step="0.01" value="1" /></label></div>
    <div class="action-row"><button type="button" data-action="regenerate">Revise this passage</button><button type="button" data-action="rebase">Rebase the prepared text</button></div><p data-role="status" class="hint" role="status"></p>`;
  host.append(panel); const $ = q => panel.querySelector(q), local = { key: null, operation: null, busy: false };
  const option = (select, value, title) => { const n = document.createElement('option'); n.value = value; n.textContent = title; select.append(n); };
  const presets = { indextts: [['index_calm', 'Calm'], ['index_tense_subtle', 'Subtle tension'], ['index_tense_clear', 'Clear tension']], cosyvoice: [['cosy_tense_subtle', 'Restrained tension'], ['cosy_angry', 'Performed anger']] };
  const drawSettings = () => {
    const row = local.operation?.job?.paragraphs?.find(r => r.id === $('[data-field="paragraph"]').value);
    const select = $('[data-field="preset"]'); select.replaceChildren(); for (const [id, name] of presets[row?.engine] || []) option(select, id, name);
    if (row) { select.value = row.preset; $('[data-field="speed"]').value = String(row.speed || 1); }
  };
  const refresh = () => {
    const p = getProject(), voice = getVoiceState(); panel.hidden = !p;
    const operation = voice.operation, key = `${p?.id}:${operation?.operation_id}:${operation?.job?.id}`;
    if (local.key !== key) {
      local.key = key; local.operation = operation; const select = $('[data-field="paragraph"]'); select.replaceChildren();
      for (const row of operation?.job?.paragraphs || []) option(select, row.id, `${row.id} · ${row.display_text || row.text}`);
      drawSettings();
    }
    const approved = p?.package?.status === 'editor_approved' && document.querySelector('#script-editor')?.value === p.package.script;
    const pending = ['submitting', 'submission_unknown', 'queued', 'running', 'cancel_requested'].includes(operation?.status) && !operation?.waiting_stopped;
    const completed = operation?.job?.status === 'completed' && operation.job.paragraphs?.length;
    $('[data-action="regenerate"]').disabled = local.busy || voice.busy || pending || !approved || !completed || operation.stale;
    $('[data-action="rebase"]').disabled = local.busy || voice.busy || pending || !approved || !completed || !voice.plan;
    $('[data-role="status"]').textContent = operation?.job?.reused_passages != null
      ? `${operation.job.reused_passages} source passages reused and ${operation.job.rendered_passages} synthesized, as reported by the completed native render.`
      : operation?.job?.reuse_candidates?.length ? `${operation.job.reuse_candidates.length} passages are eligible for reuse. The renderer will verify their files and context again.`
      : 'Each new version is prepared for listening. Using it requires the same audition and adoption steps as a full take.';
  };
  $('[data-field="paragraph"]').onchange = drawSettings;
  const submit = kind => runAction(async () => {
    const projectId = getProject()?.id, voice = getVoiceState(), source = voice.operation;
    if (!source?.job || source.job.status !== 'completed') throw Error('Choose a completed local take before revising it.');
    const operationId = crypto.randomUUID(), body = kind === 'regenerate'
      ? { operation_id: operationId, paragraph_id: $('[data-field="paragraph"]').value, settings: { preset: $('[data-field="preset"]').value, speed: Number($('[data-field="speed"]').value) } }
      : { operation_id: operationId, plan_id: voice.plan?.plan_id };
    // Keep the same new identity even when HTTP acceptance is uncertain.
    const key = `art-story-myvoice-operation:${projectId}`;
    localStorage.setItem(key, JSON.stringify({ operation_id: operationId, plan_id: voice.plan?.plan_id || source.plan_id }));
    local.busy = true; refresh();
    try {
      const operation = await api(`/api/projects/${projectId}/voice/jobs/${source.operation_id}/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (getProject()?.id === projectId) await onSubmitted(operation);
    } catch (error) {
      if (getProject()?.id === projectId) await onSubmitted(error.body?.operation_id ? error.body : { project_id: projectId, operation_id: operationId,
        plan_id: voice.plan?.plan_id || source.plan_id, status: 'submission_unknown' });
      throw error;
    }
    finally { local.busy = false; refresh(); }
  });
  $('[data-action="regenerate"]').onclick = () => submit('regenerate'); $('[data-action="rebase"]').onclick = () => submit('rebase');
  return { refresh, destroy() { panel.remove(); } };
}
