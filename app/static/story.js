(function () {
  const el = (tag, text) => { const n = document.createElement(tag); if (text) n.textContent = text; return n; };
  window.StoryDirector = { mount(host, { project, api, getProject, onSaved, onError }) {
    const id = project.id; const active = () => host.isConnected && getProject()?.id === id;
    host.replaceChildren(el('h3', 'Story direction'));
    host.append(el('p', 'Prepare three hooks, select the promise, then draft a grounded script. Your saved script stays available until a new draft passes verification.'));
    const actions = el('div'); actions.className = 'action-row'; host.append(actions);
    const brief = el('button', 'Prepare three hooks'); brief.type = 'button'; brief.disabled = !project.analysis; actions.append(brief);
    const script = el('button', 'Draft from selected hook'); script.type = 'button'; script.disabled = !project.story; actions.append(script);
    const status = el('p'); status.className = 'hint'; status.setAttribute('role', 'status'); host.append(status);
    const perform = async (route, body, method = 'POST') => {
      brief.disabled = script.disabled = true; status.textContent = 'Preparing a bounded editorial proposal…';
      try { const result = await api(`/api/projects/${id}/story/${route}`, { method, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, ...(method === 'POST' ? { ai_provider: document.querySelector('#ai-provider-select')?.value || 'auto' } : {}) }) }); if (active()) onSaved(result); }
      catch (error) { if (active()) { status.textContent = error.message; onError?.(error); } }
      finally { if (active()) { brief.disabled = !project.analysis; script.disabled = !project.story; } }
    };
    brief.onclick = () => perform('brief', {}); script.onclick = () => perform('script', {});
    if (project.story?.brief) {
      host.append(el('p', project.story.brief.central_question));
      for (const hook of project.story.brief.hooks || []) {
        const card = el('article'); card.className = 'result-card';
        card.append(el('strong', hook.text), el('p', `Opening: ${hook.opening_region_id} · ${hook.promise}`), el('p', `Payoff: ${hook.payoff}`), el('p', hook.rationale));
        const select = el('button', project.story.selected_hook_id === hook.id ? 'Selected' : 'Use this hook'); select.type = 'button';
        select.disabled = project.story.selected_hook_id === hook.id; select.onclick = () => perform('selection', { hook_id: hook.id }, 'PUT'); card.append(select); host.append(card);
      }
    }
    for (const issue of project.package?.story?.verification?.issues || []) host.append(el('p', `Review: ${issue.reason}`));
  } };
})();
