(function () {
  'use strict';
  const node = (tag, text, className) => { const element = document.createElement(tag); if (text != null) element.textContent = text; if (className) element.className = className; return element; };
  function field(label, element) { const host = node('label', label); host.append(element); return host; }
  function mount(host, options) {
    const projectId = options.project.id;
    const active = () => host.isConnected && options.getProject()?.id === projectId;
    host.replaceChildren(node('summary', 'Evidence for narration'));
    const content = node('div'); host.append(content);
    const message = node('p', 'Loading source links and visual observations…', 'hint'); content.append(message);
    const render = (pack) => {
      if (!active()) return;
      content.replaceChildren();
      content.append(node('p', 'Keep what is visible, what a source supports and your interpretation separate. Reviewing a quote does not automatically verify historical truth.', 'hint'));
      content.append(node('p', `${pack.counts.supported_facts} supported facts · ${pack.counts.needs_review} claims to review`, 'hint'));
      const warnings = node('ul', null, 'hint'); (pack.warnings || []).forEach(text => warnings.append(node('li', text))); content.append(warnings);
      const observations = node('details'); observations.append(node('summary', 'Visual suggestions — identities and intentions are unverified'));
      const visible = node('ul'); (pack.observations || []).forEach(claim => visible.append(node('li', claim.text))); observations.append(visible); content.append(observations);
      const rows = node('div', null, 'evidence-claims'); content.append(rows);
      const addClaim = (saved = {}) => {
        if (rows.children.length >= 24) return;
        const row = node('article', null, 'result-card evidence-claim'); row._claimId = saved.claim_id;
        const kind = node('select'); kind.dataset.evidence = 'kind';
        for (const [value, label] of [['observation', 'Visual observation'], ['fact', 'Sourced fact'], ['interpretation', 'Interpretation']]) {
          const option = node('option', label); option.value = value; kind.append(option);
        }
        kind.value = saved.kind || 'observation'; row.append(field('Type', kind));
        const text = node('textarea'); text.dataset.evidence = 'text'; text.rows = 3; text.maxLength = 1000; text.value = saved.text || ''; row.append(field('Claim', text));
        const regions = node('select'); regions.multiple = true; regions.dataset.evidence = 'regions'; regions.setAttribute('aria-label', 'Supporting image details');
        for (const region of pack.regions) { const option = node('option', region.label); option.value = region.region_id; option.selected = (saved.region_ids || []).includes(region.region_id); regions.append(option); }
        row.append(field('Image details (optional)', regions));
        const references = node('div'); references.dataset.evidence = 'references'; row.append(references);
        const addReference = (reference = {}) => {
          if (references.children.length >= 3) return;
          const entry = node('div', null, 'evidence-reference');
          const source = node('select'); source.dataset.evidence = 'source';
          const empty = node('option', 'Choose a source'); empty.value = ''; source.append(empty);
          pack.sources.forEach(record => { const option = node('option', record.title); option.value = record.source_id; source.append(option); });
          source.value = reference.source_id || ''; entry._sourceVersion = reference.source_version || '';
          source.addEventListener('change', () => { entry._sourceVersion = pack.sources.find(record => record.source_id === source.value)?.source_version || ''; });
          entry.append(field('Supporting source', source));
          const excerpt = node('textarea'); excerpt.dataset.evidence = 'excerpt'; excerpt.rows = 3; excerpt.maxLength = 1200; excerpt.value = reference.excerpt || '';
          entry.append(field('Exact supporting quote from the attached extract', excerpt));
          const remove = node('button', 'Remove source'); remove.type = 'button'; remove.addEventListener('click', () => entry.remove()); entry.append(remove); references.append(entry);
        };
        (saved.source_refs || []).forEach(addReference);
        const sourceButton = node('button', 'Link a source'); sourceButton.type = 'button'; sourceButton.addEventListener('click', () => addReference()); row.append(sourceButton);
        const reviewed = node('input'); reviewed.type = 'checkbox'; reviewed.dataset.evidence = 'reviewed'; reviewed.checked = saved.editor_verified === true;
        row.append(field('I checked this claim and its supporting evidence', reviewed));
        const disputed = node('input'); disputed.type = 'checkbox'; disputed.dataset.evidence = 'disputed'; disputed.checked = saved.state === 'disputed'; row.append(field('Evidence is disputed', disputed));
        if (saved.state) row.append(node('p', `${saved.state}: ${(saved.issues || []).join(' ')}`, 'hint'));
        const remove = node('button', 'Remove claim'); remove.type = 'button'; remove.addEventListener('click', () => row.remove()); row.append(remove); rows.append(row);
      };
      (pack.claims || []).forEach(addClaim);
      const add = node('button', 'Add claim'); add.type = 'button'; add.addEventListener('click', () => addClaim()); content.append(add);
      const save = node('button', 'Save evidence review', 'secondary-btn'); save.type = 'button'; content.append(save);
      const status = node('p', '', 'hint'); status.setAttribute('role', 'status'); content.append(status);
      save.addEventListener('click', async () => {
        const claims = [...rows.children].map(row => ({ ...(row._claimId ? { claim_id: row._claimId } : {}),
          kind: row.querySelector('[data-evidence="kind"]').value, text: row.querySelector('[data-evidence="text"]').value,
          region_ids: [...row.querySelector('[data-evidence="regions"]').selectedOptions].map(option => option.value),
          source_refs: [...row.querySelector('[data-evidence="references"]').children].map(entry => ({
            source_id: entry.querySelector('[data-evidence="source"]').value, source_version: entry._sourceVersion,
            excerpt: entry.querySelector('[data-evidence="excerpt"]').value })),
          editor_verified: row.querySelector('[data-evidence="reviewed"]').checked,
          ...(row.querySelector('[data-evidence="disputed"]').checked ? { state: 'disputed' } : {}) }));
        save.disabled = true; status.textContent = 'Saving evidence review…';
        try {
          const result = await options.api(`/api/projects/${projectId}/evidence`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ claims }) });
          if (!active()) return;
          options.onSaved(result.project);
        } catch (error) { if (active()) status.textContent = error.message; }
        finally { save.disabled = false; }
      });
    };
    options.api(`/api/projects/${projectId}/evidence`).then(render).catch(error => { if (active()) message.textContent = error.message; });
  }
  window.EvidenceEditor = { mount };
}());
