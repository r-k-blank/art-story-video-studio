export function mountWorkflows(host, { api, getProject, onAccepted }) {
  const panel = document.createElement('section'); panel.className = 'panel'; panel.id = 'workflows-panel'; panel.hidden = true;
  panel.innerHTML = `<div class="section-heading"><div><h2>Production runs</h2></div><p>Generate an isolated proposal, review it once and accept it as a new project. The current project stays available.</p></div>
    <div class="action-row"><select data-role="mode" aria-label="Production mode"><option value="auto-draft">AutoDraft · image to preview</option><option value="approved-continuation">Continue approved script</option><option value="guided">Guided · prepare story first</option></select><label class="checkbox" title="30–45 s, detailed pacing, on-screen headline, kinetic captions, whole-painting reveal and a return-to-opening loop. Applied to the run only; this project is unchanged."><input type="checkbox" data-role="shorts" /> Shorts / Reels preset</label><button type="button" data-action="start">Start production run</button><button type="button" data-action="refresh">Refresh runs</button></div>
    <p data-role="status" class="hint" role="status"></p><div class="action-row"><button type="button" data-action="queue-toggle">Pause after current run</button></div><p data-role="queue-status" class="hint" role="status"></p><details><summary>Shared queue order</summary><p data-role="queue-count" class="hint"></p><ol data-role="queue-list"></ol></details><p data-role="storage" class="hint"></p>
    <details><summary>Review preview archive storage</summary><p class="hint">Inspect sizes before deleting. Cleanup is always manual; accepted projects are stored separately and remain available.</p><div class="action-row"><button type="button" data-action="archive-refresh">Inspect archive sizes</button><button type="button" data-action="archive-delete" disabled>Delete selected archives</button></div><p data-role="archive-status" class="hint" role="status"></p><ul data-role="archive-list"></ul></details><div data-role="runs"></div>
    <details><summary>Queue several projects</summary><p class="hint">One shared production queue. Local voice jobs also share the GPU with MyVoice. A saved batch ID makes a retry safe if the response is interrupted.</p><div data-role="batch-projects"></div><p data-role="batch-status" class="hint" role="status"></p><ul data-role="batch-results"></ul><div class="action-row"><button type="button" data-action="batch">Queue selected projects</button><button type="button" data-action="batch-reset" hidden>Choose a different batch</button></div></details>
    <section data-role="review" hidden></section>`;
  host.append(panel); const $ = selector => panel.querySelector(selector);
  const BATCH_KEY = 'art-video-studio.pending-workflow-batch.v1';
  const readBatch = () => {
    try {
      const value = JSON.parse(localStorage.getItem(BATCH_KEY) || 'null');
      if (value && typeof value.batch_id === 'string' && Array.isArray(value.project_ids)
        && value.project_ids.length > 0 && value.project_ids.length <= 10
        && value.project_ids.every(id => /^[a-f0-9]{32}$/.test(id))
        && ['guided', 'auto-draft', 'approved-continuation'].includes(value.mode)
        && (value.shorts === undefined || typeof value.shorts === 'boolean')) return value;
    } catch {}
    return null;
  };
  const local = { projectId: null, epoch: 0, controller: null, timer: null, pendingBatch: readBatch(), queuePaused: false, archives: [] };
  const el = (tag, text, parent) => { const node = document.createElement(tag); if (text != null) node.textContent = text; parent?.append(node); return node; };
  const message = text => { $('[data-role="status"]').textContent = text; };
  const base = () => `/api/projects/${getProject()?.id}/workflows`;
  const action = async (url, body = {}, method = 'POST') => {
    const id = getProject()?.id; try { const result = await api(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); if (getProject()?.id === id) { await refresh(); return result; } }
    catch (error) { if (getProject()?.id === id) message(error.message); }
  };
  async function review(run) {
    const id = getProject()?.id, epoch = local.epoch;
    try {
      const result = await api(`${base()}/${run.id}/review`); if (id !== getProject()?.id || epoch !== local.epoch) return;
      const target = $('[data-role="review"]'); target.hidden = false; target.replaceChildren();
      el('h3', 'Review the proposal', target); el('p', 'This is a draft preview. Acceptance creates a separate project with your explicit script approval.', target);
      el('p', result.proposal.package?.script || 'No complete script is available.', target);
      const claims = el('ul', null, target); for (const claim of result.proposal.package?.claims_used || []) el('li', claim, claims);
      for (const issue of result.proposal.package?.claims_to_verify || []) el('p', `Check: ${issue}`, target);
      for (const source of result.proposal.research?.sources || []) {
        const item = el('p', source.title, target); el('span', ` — ${source.summary || ''}`, item);
        try { const url = new URL(source.url); if (url.protocol === 'https:') { const link = el('a', ' Source', item); link.href = url.href; link.target = '_blank'; link.rel = 'noreferrer'; } } catch {}
      }
      if (result.proposal.render?.validated) { const video = el('video', null, target); video.controls = true; video.preload = 'metadata'; video.style.maxHeight = '400px'; video.src = `${base()}/${run.id}/preview`; }
      const lint = result.proposal.render?.retention_lint;
      if (lint) {
        el('h4', `Shorts readiness · ${lint.summary?.warnings || 0} to review, ${lint.summary?.notes || 0} notes`, target);
        const findings = el('ul', null, target); findings.className = 'readiness-list';
        for (const finding of lint.findings || []) { const item = el('li', null, findings); item.className = `readiness-${finding.severity}`; el('span', `${Number.isFinite(finding.start_seconds) ? `${finding.start_seconds.toFixed(1)} s · ` : ''}${finding.message}`, item); }
        if (!(lint.findings || []).length) el('li', 'No timing, loop or framing risks found by the local checks.', findings).className = 'readiness-ok';
        el('p', lint.heuristic || '', target).className = 'hint';
      }
      const label = el('label', null, target); label.className = 'checkbox'; const checked = el('input', null, label); checked.type = 'checkbox';
      label.append(document.createTextNode('I reviewed the complete script and supporting sources, and listened to the preview voice when present.'));
      const accept = el('button', 'Accept as a new project', target); accept.type = 'button'; accept.disabled = true; checked.onchange = () => { accept.disabled = !checked.checked; };
      accept.onclick = async () => { accept.disabled = true; const project = await action(`${base()}/${run.id}/accept`, { script_reviewed: true, sources_reviewed: true, audio_auditioned: Boolean(result.proposal.audio_filename) }); if (project) { target.hidden = true; onAccepted(project); } else accept.disabled = false; };
    } catch (error) { if (id === getProject()?.id) message(error.message); }
  }
  async function refresh() {
    clearTimeout(local.timer); const project = getProject(); panel.hidden = !project;
    if (!project) { local.controller?.abort(); local.projectId = null; local.epoch++; return; }
    if (local.projectId !== project.id) { local.projectId = project.id; local.epoch++; local.controller?.abort(); local.controller = new AbortController(); $('[data-role="review"]').hidden = true;
      $('[data-role="shorts"]').checked = project.presentation?.shorts?.enabled === true; syncShorts(); }
    const id = project.id, epoch = local.epoch;
    try {
      const result = await api(`${base()}`, { signal: local.controller.signal }); if (id !== getProject()?.id || epoch !== local.epoch) return;
      const storage = result.storage; $('[data-role="storage"]').textContent = `${(storage.bytes / 1024 ** 2).toFixed(1)} MB archived · ${(storage.reserved_bytes / 1024 ** 2).toFixed(0)} MB reserved · ${(storage.limit_bytes / 1024 ** 3).toFixed(0)} GB preview budget. Cloud cost remains unavailable unless reported.`;
      local.queuePaused = result.queue?.paused === true;
      $('[data-action="queue-toggle"]').textContent = local.queuePaused ? 'Resume production queue' : 'Pause after current run';
      $('[data-action="queue-toggle"]').disabled = Boolean(result.queue_error);
      $('[data-role="queue-status"]').textContent = result.queue_error ? result.queue_error : local.queuePaused
        ? `Queue paused. Current run ${result.queue?.active_run_id || 'none'} will finish; queued runs keep their saved order.`
        : result.queue?.active_run_id ? `Queue active. Current run ${result.queue.active_run_id}; next ${result.queue.next_run_id || 'none'}.`
          : `Queue ready. Next run ${result.queue?.next_run_id || 'none'}.`;
      const queued = result.queue?.pending_runs || [], queueList = $('[data-role="queue-list"]'); queueList.replaceChildren();
      $('[data-role="queue-count"]').textContent = `${result.queue?.pending_count || 0} active/queued runs; showing up to 100 in saved order.`;
      for (const [index, run] of queued.entries()) el('li', `${run.state === 'running' ? 'Active' : `Position ${index + 1}`} · ${run.mode} · project ${run.project_id.slice(0, 8)} · ${run.id}`, queueList);
      const list = $('[data-role="runs"]'); list.replaceChildren();
      for (const run of [...result.runs].reverse()) {
        const card = el('article', null, list); card.className = 'result-card'; el('strong', `${run.mode}${run.options?.shorts ? ' · Shorts preset' : ''} · ${run.state}`, card);
        el('p', run.steps.map(s => `${s.id}: ${s.state}`).join(' → '), card); if (run.error) el('p', run.error, card);
        const buttons = el('div', null, card); buttons.className = 'action-row';
        const button = (title, callback) => { const item = el('button', title, buttons); item.type = 'button'; item.onclick = callback; };
        if (['queued', 'running'].includes(run.state)) button('Cancel this run', () => action(`${base()}/${run.id}/cancel`));
        if (['failed', 'cancelled'].includes(run.state)) {
          if (run.steps.some(s => s.state === 'uncertain')) {
            const label = el('label', null, card); label.className = 'checkbox'; const checked = el('input', null, label); checked.type = 'checkbox'; label.append(document.createTextNode('I acknowledge that the interrupted cloud request may already have incurred usage.'));
            const retry = el('button', 'Retry uncertain stage', card); retry.type = 'button'; retry.disabled = true; checked.onchange = () => { retry.disabled = !checked.checked; }; retry.onclick = () => action(`${base()}/${run.id}/resume`, { retry_uncertain: true });
          } else button('Resume saved checkpoints', () => action(`${base()}/${run.id}/resume`));
        }
        if (run.state === 'waiting_for_review') button('Review complete proposal', () => review(run));
      }
      if (!result.runs.length) el('p', 'No production runs yet.', list);
      if (result.runs.some(r => ['queued', 'running'].includes(r.state))) local.timer = setTimeout(refresh, 2500);
    } catch (error) { if (error.name !== 'AbortError' && id === getProject()?.id) message(error.message); }
  }
  // The preset needs a rendered preview (not Guided) and a vertical project.
  function shortsAllowed() { return $('[data-role="mode"]').value !== 'guided' && getProject()?.format !== 'horizontal'; }
  function syncShorts() { const field = $('[data-role="shorts"]'); field.disabled = !shortsAllowed(); }
  $('[data-role="mode"]').addEventListener('change', syncShorts);
  const shortsRequested = () => shortsAllowed() && $('[data-role="shorts"]').checked;
  $('[data-action="start"]').onclick = () => action(base(), { mode: $('[data-role="mode"]').value, ...(shortsRequested() ? { shorts: true } : {}) });
  $('[data-action="refresh"]').onclick = refresh;
  $('[data-action="queue-toggle"]').onclick = () => action(`/api/workflows/queue/${local.queuePaused ? 'resume' : 'pause'}`);
  async function inspectArchives() {
    const status = $('[data-role="archive-status"]'), list = $('[data-role="archive-list"]'), remove = $('[data-action="archive-delete"]');
    status.textContent = 'Inspecting saved preview sizes…'; list.replaceChildren(); remove.disabled = true;
    try {
      const result = await api('/api/workflows/archive/candidates'); local.archives = result.candidates || [];
      for (const archive of local.archives) {
        const label = el('label', null, list); label.className = 'checkbox';
        const checkbox = el('input', null, label); checkbox.type = 'checkbox'; checkbox.value = archive.id;
        const accepted = archive.accepted_project_id ? ` · accepted project ${archive.accepted_project_id.slice(0, 8)} is separate` : '';
        const warning = archive.note ? ` · ${archive.note}` : '';
        label.append(document.createTextNode(`${archive.project_id.slice(0, 8)} · ${archive.mode} · ${archive.state} · ${(archive.bytes / 1024 ** 2).toFixed(1)} MB · ${new Date(archive.created_at).toLocaleString()}${accepted}${warning}`));
      }
      status.textContent = `${local.archives.length} removable preview archives listed. Active, queued and pending-acceptance runs are excluded.`;
      list.onchange = () => { remove.disabled = !list.querySelector('input:checked'); };
    } catch (error) { status.textContent = error.message || 'Archive sizes could not be inspected.'; }
  }
  $('[data-action="archive-refresh"]').onclick = inspectArchives;
  $('[data-action="archive-delete"]').onclick = async event => {
    const button = event.currentTarget, ids = [...$('[data-role="archive-list"]').querySelectorAll('input:checked')].map(input => input.value);
    if (!ids.length || !window.confirm(`Delete ${ids.length} selected preview archive(s)? Accepted projects remain separate.`)) return;
    button.disabled = true;
    try {
      const result = await api('/api/workflows/archive', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run_ids: ids }) });
      $('[data-role="archive-status"]').textContent = `${result.removed} preview archive(s) deleted. Project files and accepted projects remain.`;
      await inspectArchives(); await refresh();
    } catch (error) { $('[data-role="archive-status"]').textContent = error.message || 'The deletion was rejected; inspect the current archive list before retrying.'; }
    finally { button.disabled = false; }
  };
  const batch = $('[data-role="batch-projects"]');
  panel.querySelector('details').addEventListener('toggle', async event => {
    if (!event.target.open) return; const id = getProject()?.id;
    try { const values = await api('/api/projects'); if (id !== getProject()?.id) return; batch.replaceChildren(); for (const project of values.projects || values || []) {
      const label = el('label', null, batch); label.className = 'checkbox'; const input = el('input', null, label); input.type = 'checkbox'; input.value = project.id; label.append(document.createTextNode(`${project.artist || ''} · ${project.artwork_title || project.id.slice(0, 8)}`));
    } } catch (error) { message(error.message); }
  });
  function renderBatchState() {
    const request = local.pendingBatch, resultList = $('[data-role="batch-results"]'); resultList.replaceChildren();
    $('[data-action="batch-reset"]').hidden = !request?.confirmed;
    const button = $('[data-action="batch"]');
    if (!request) { button.textContent = 'Queue selected projects'; $('[data-role="batch-status"]').textContent = ''; return; }
    const results = Array.isArray(request.results) ? request.results : [];
    for (const result of results) {
      const item = el('li', null, resultList);
      const label = request.labels?.[result.project_id] || result.project_id.slice(0, 8);
      item.textContent = result.error ? `${label}: ${result.error}` : `${label}: ${result.run?.state || 'queued'} · run ${result.run?.id || 'saved'}`;
    }
    const errors = results.filter(item => item.error).length;
    $('[data-role="batch-status"]').textContent = request.confirmed
      ? `${request.project_ids.length - errors}/${request.project_ids.length} projects have a saved queue result. Retrying reuses this batch ID.`
      : `A batch request is saved for ${request.project_ids.length} projects. Retry it to reconcile the same IDs; do not create a new batch while the response is unknown.`;
    button.textContent = request.confirmed ? (errors ? 'Retry this batch' : 'Batch queued') : 'Send or reconcile saved batch';
    button.disabled = Boolean(request.confirmed && !errors);
  }
  renderBatchState();
  $('[data-action="batch-reset"]').onclick = () => {
    if (!local.pendingBatch?.confirmed) return;
    try { localStorage.removeItem(BATCH_KEY); local.pendingBatch = null; renderBatchState(); }
    catch { $('[data-role="batch-status"]').textContent = 'The saved batch could not be cleared. Storage is unchanged.'; }
  };
  $('[data-action="batch"]').onclick = async event => {
    const button = event.currentTarget;
    if (local.pendingBatch?.confirmed && !local.pendingBatch.results?.some(result => result.error)) return;
    if (!local.pendingBatch) {
      const inputs = [...batch.querySelectorAll('input:checked')], ids = inputs.map(input => input.value);
      if (!ids.length) { $('[data-role="batch-status"]').textContent = 'Select at least one project first.'; return; }
      const projects = new Map([...batch.querySelectorAll('label')].map(label => [label.querySelector('input')?.value, label.textContent.trim()]));
      local.pendingBatch = { batch_id: crypto.randomUUID(), project_ids: ids, mode: $('[data-role="mode"]').value, ...($('[data-role="mode"]').value !== 'guided' && $('[data-role="shorts"]').checked ? { shorts: true } : {}),
        labels: Object.fromEntries(ids.map(id => [id, projects.get(id) || id.slice(0, 8)])), confirmed: false };
      try { localStorage.setItem(BATCH_KEY, JSON.stringify(local.pendingBatch)); }
      catch { local.pendingBatch = null; $('[data-role="batch-status"]').textContent = 'The batch ID could not be saved locally, so nothing was queued. Free local storage and try again.'; return; }
    }
    const request = local.pendingBatch; button.disabled = true;
    try {
      const response = await api('/api/workflows/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_ids: request.project_ids, mode: request.mode, batch_id: request.batch_id, ...(request.shorts ? { shorts: true } : {}) }) });
      if (!Array.isArray(response?.results) || response.results.length !== request.project_ids.length
        || response.results.some((result, index) => result?.project_id !== request.project_ids[index]
          || (result.run == null && typeof result.error !== 'string'))) throw new Error('The server returned an incomplete batch receipt.');
      request.results = response.results; request.confirmed = true;
      localStorage.setItem(BATCH_KEY, JSON.stringify(request)); renderBatchState(); await refresh();
    } catch (error) {
      $('[data-role="batch-status"]').textContent = `${error.message || 'The batch response was interrupted.'} The same saved batch ID will be reused on retry.`;
      renderBatchState();
    } finally { button.disabled = false; renderBatchState(); }
  };
  return { refresh, destroy() { clearTimeout(local.timer); local.controller?.abort(); local.epoch++; panel.remove(); } };
}
