export function mountPronunciation(host, { api, getProject, onSaved }) {
  const panel = document.createElement('details'); panel.innerHTML = '<summary>Pronunciation glossary</summary><p class="hint">Write an explicit spoken spelling for a name. The script and subtitles keep their original spelling. Listen to each resulting take before using it.</p><div data-role="rows"></div><button type="button" data-action="add">Add name</button><button type="button" data-action="save">Save project pronunciations</button><p data-role="status" class="hint" role="status"></p><p data-role="preview" class="hint"></p>';
  host.append(panel); const $ = q => panel.querySelector(q), local = { id: null, epoch: 0 };
  const el = (tag, text, parent) => { const n = document.createElement(tag); if (text) n.textContent = text; parent?.append(n); return n; };
  const add = (entry = {}) => {
    if ($('[data-role="rows"]').children.length >= 24) return;
    const row = el('div', null, $('[data-role="rows"]')); row.className = 'settings-grid'; row._id = entry.id || crypto.randomUUID();
    for (const [key, title, max] of [['display', 'Written name', 100], ['spoken', 'Spoken spelling', 180]]) { const label = el('label', title, row), input = el('input', null, label); input.dataset.field = key; input.maxLength = max; input.value = entry[key] || ''; }
    for (const [key, title] of [['enabled', 'Use this spelling'], ['auditioned', 'I have auditioned this spelling']]) { const label = el('label', null, row); label.className = 'checkbox'; const input = el('input', null, label); input.type = 'checkbox'; input.dataset.field = key; input.checked = entry[key] ?? key === 'enabled'; label.append(document.createTextNode(title)); }
    const remove = el('button', 'Remove', row); remove.type = 'button'; remove.onclick = () => row.remove();
  };
  $('[data-action="add"]').onclick = () => add();
  $('[data-action="save"]').onclick = async event => {
    const id = getProject()?.id, epoch = local.epoch; event.currentTarget.disabled = true;
    try {
      const entries = [...$('[data-role="rows"]').children].map(row => ({ id: row._id, ...Object.fromEntries([...row.querySelectorAll('[data-field]')].map(input => [input.dataset.field, input.type === 'checkbox' ? input.checked : input.value])) }));
      const result = await api(`/api/projects/${id}/pronunciation`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries }) });
      if (id === getProject()?.id && epoch === local.epoch) { onSaved(result.project); $('[data-role="status"]').textContent = 'Project pronunciations saved. A changed spoken text requires a new take.'; }
    } catch (error) { if (id === getProject()?.id) $('[data-role="status"]').textContent = error.message; }
    finally { if (panel.isConnected) $('[data-action="save"]').disabled = false; }
  };
  return { refresh() {
    const p = getProject(); panel.hidden = !p; local.epoch++; local.id = p?.id;
    $('[data-role="rows"]').replaceChildren(); for (const entry of p?.pronunciation?.entries || []) add(entry);
    $('[data-role="preview"]').textContent = p?.voice_pronunciation_stale ? 'The glossary changed after the current voice. Prepare and listen to a new take.' : '';
  }, destroy() { local.epoch++; panel.remove(); } };
}
