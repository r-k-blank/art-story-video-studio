(function () {
  const el = (tag, text) => { const n = document.createElement(tag); if (text) n.textContent = text; return n; };
  window.StoryDirector = {
    // Hooks belong to the evidence they were written from. After the sources,
    // claims or image analysis change, the saved hooks can no longer be drafted
    // from, so the one-step "create package" action prepares current ones first.
    // The explicit "Draft from selected hook" button never replaces a selection.
    async draft({ project, api, request }) {
      const route = `/api/projects/${project.id}`;
      let current = typeof project.story?.evidence_version === 'string';
      if (current) current = (await api(`${route}/evidence`))?.version === project.story.evidence_version;
      if (!current) await api(`${route}/story/brief`, request());
      return api(`${route}/story/script`, request());
    },
    mount(host, { project, api, getProject, onSaved, onError }) {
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
      const brief = project.story.brief;
      host.append(el('p', brief.central_question));
      if (brief.insight) { const insight = el('p', `By the end: ${brief.insight}`); insight.className = 'hint'; host.append(insight); }
      const families = { historical_context: 'History', detail_reveal: 'Detail', relationship: 'Relationship', contrast: 'Contrast', viewer_challenge: 'Viewer challenge' };
      const scoreLabels = [['specificity', 'Specific'], ['curiosity', 'Curiosity'], ['evidence', 'Evidence'], ['payoff', 'Payoff']];
      for (const hook of brief.hooks || []) {
        const card = el('article'); card.className = 'result-card';
        const opening = (project.analysis?.result?.regions || []).find(region => region.id === hook.opening_region_id)?.label || hook.opening_region_id;
        const label = [families[hook.family], hook.id === brief.recommended_id ? 'recommended' : ''].filter(Boolean).join(' · ');
        if (label) { const badge = el('p', label); badge.className = 'hint'; card.append(badge); }
        card.append(el('strong', hook.text), el('p', `First frame: ${opening} · ${hook.promise}`), el('p', `Payoff: ${hook.payoff}`), el('p', hook.rationale));
        if (hook.scores) { const scores = el('p', scoreLabels.filter(([key]) => Number.isInteger(hook.scores[key])).map(([key, title]) => `${title} ${hook.scores[key]}/5`).join(' · ')); scores.className = 'hint'; card.append(scores); }
        for (const ref of hook.source_refs || []) { const quote = el('p', `Source quote, check before approval: “${ref.quote}”`); quote.className = 'hint'; card.append(quote); }
        const select = el('button', project.story.selected_hook_id === hook.id ? 'Selected' : 'Use this hook'); select.type = 'button';
        select.disabled = project.story.selected_hook_id === hook.id; select.onclick = () => perform('selection', { hook_id: hook.id }, 'PUT'); card.append(select); host.append(card);
      }
    }
    for (const issue of project.package?.story?.verification?.issues || []) host.append(el('p', `Review: ${issue.reason}`));
  } };
})();
