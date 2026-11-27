// Manual observations only. This widget never publishes or calls platform APIs.
export function mountExperiments(host, { api, getProject, onError = () => {} }) {
  const panel = document.createElement('section');
  panel.className = 'panel'; panel.id = 'experiments-panel'; panel.hidden = true;
  panel.innerHTML = `<div class="section-heading"><div><h2>Results &amp; comparisons</h2><p>Keep each exported variant and compare observations you actually collected.</p></div></div>
    <p data-role="status" class="hint" role="status"></p>
    <div class="actions"><button type="button" data-action="refresh">Refresh results</button><button type="button" data-action="capture">Capture current export</button><a data-role="download">Download experiment data</a><a data-role="template">CSV template</a></div>
    <div data-role="summary" class="hint"></div>
    <details><summary>Import platform observations</summary><p class="hint">Choose the exact exported video and the metric reported by your platform. Raw views and engaged views are different. Missing metrics stay unavailable.</p>
      <div class="settings-grid" data-role="import-fields">
        <label>Exported variant<select data-field="variant_id"></select></label>
        <label>Platform<select data-field="platform"><option value="youtube_shorts">YouTube Shorts</option><option value="instagram_reels">Instagram Reels</option><option value="tiktok">TikTok</option><option value="other">Other platform</option></select></label>
        <label>Observation window<select data-field="window"><option value="24h">Around 24 hours</option><option value="72h">Around 72 hours</option><option value="7d">Around 7 days</option></select></label>
        <label>Publication reference<input data-field="publication_id" maxlength="200" placeholder="Platform video ID or your publication reference" /></label>
        <label>Published at<input data-field="published_at" type="datetime-local" /></label><label>Observed at<input data-field="observed_at" type="datetime-local" /></label>
        <label>Metric meaning<select data-field="metric"></select></label><label>Value column in CSV<input data-field="value-column" value="value" maxlength="100" /></label>
        <label>Metric definition<textarea data-field="definition" rows="2" maxlength="1000" placeholder="Copy the definition used in this platform report."></textarea></label>
        <label>Report source<textarea data-field="source" rows="2" maxlength="1000" placeholder="Report name, capture date or a reference you can verify."></textarea></label>
        <label>Matched comparison group <span class="optional">optional</span><input data-field="pair_id" maxlength="100" placeholder="Use the same group for paired publications." /></label>
        <label>Instagram Trial Reel <span class="optional">optional</span><select data-field="trial_reel"><option value="">Not recorded</option><option value="true">Yes, shared as a Trial Reel</option><option value="false">No, a regular post</option></select></label>
        <label>Role in the test <span class="optional">optional</span><select data-field="variant_role"><option value="">Not recorded</option><option value="control">Control</option><option value="variant">Variant</option></select></label>
        <label>JSON or CSV file<input data-field="file" type="file" accept=".json,.csv,application/json,text/csv" /></label>
      </div>
      <details><summary>Additional CSV mapping</summary><p class="hint">Canonical columns from the template are read automatically. Enter a different column name here when your report uses one. A blank cell can use the defaults above.</p>
        <div class="settings-grid"><label>Publication reference column<input data-map="publication_id" maxlength="100" /></label><label>Published time column<input data-map="published_at" maxlength="100" /></label><label>Observed time column<input data-map="observed_at" maxlength="100" /></label><label>Comparison group column<input data-map="pair_id" maxlength="100" /></label><label>Numerator column<input data-map="numerator" maxlength="100" /></label><label>Denominator column<input data-map="denominator" maxlength="100" /></label><label>Denominator definition<textarea data-field="denominator_definition" rows="2" maxlength="1000" placeholder="Leave blank when the platform does not provide a denominator."></textarea></label></div>
      </details><button type="button" data-action="import">Import observations</button>
    </details>
    <div data-role="observations"></div><div data-role="curve"></div>
    <details><summary>Compare two variants</summary><p class="hint">Match one changed choice, similar video ages and durations, and the same metric definitions. This is an observational comparison, not a causal A/B verdict.</p>
      <div class="settings-grid"><label>First export<select data-compare="left_variant_id"></select></label><label>Second export<select data-compare="right_variant_id"></select></label><label>One changed choice<select data-compare="variable"><option value="hook">Hook and opening frame</option><option value="reveal">Reveal timing</option><option value="duration">Duration</option><option value="voice">Voice interpretation</option><option value="captions">Captions</option><option value="mix">Audio mix</option><option value="ending">Ending</option><option value="headline">On-screen headline</option></select></label><label>Metric<select data-compare="metric"></select></label><label>Observation window<select data-compare="window"><option value="24h">24 hours</option><option value="72h">72 hours</option><option value="7d">7 days</option></select></label><label>Platform<select data-compare="platform"><option value="youtube_shorts">YouTube Shorts</option><option value="instagram_reels">Instagram Reels</option><option value="tiktok">TikTok</option><option value="other">Other platform</option></select></label></div>
      <label class="checkbox"><input data-role="conditions-differ" type="checkbox" /> Audience or publication conditions differed</label><label>Comparison notes<textarea data-role="comparison-notes" rows="2" maxlength="2000"></textarea></label><button type="button" data-action="compare">Compare observed results</button>
      <div data-role="comparison" role="status"></div><div data-role="saved-comparisons"></div>
    </details>`;
  host.append(panel);
  const $ = selector => panel.querySelector(selector);
  const local = { projectId: null, epoch: 0, controller: null, variants: [], observations: [], comparisons: [], metrics: {} };
  const status = message => { $('[data-role="status"]').textContent = message; };
  const node = (tag, content, parent) => { const element = document.createElement(tag); if (content != null) element.textContent = content; if (parent) parent.append(element); return element; };
  const label = variant => `${variant.title || variant.artwork?.title || 'Untitled export'} · ${variant.render?.duration_seconds ?? '?'}s · ${new Date(variant.created_at).toLocaleString()}`;
  const options = (select, values) => {
    const previous = select.value; select.replaceChildren();
    for (const [value, title] of values) { const item = node('option', title, select); item.value = value; }
    if (values.some(([value]) => value === previous)) select.value = previous;
  };
  const projectPath = () => `/api/projects/${getProject()?.id}/experiments`;
  const error = caught => { status(caught.message || 'The observations could not be checked. Existing data was preserved.'); onError(caught); };
  const active = (projectId, epoch) => getProject()?.id === projectId && local.epoch === epoch;
  const safeNumber = value => value == null ? 'Unavailable' : Number(value).toLocaleString(undefined, { maximumFractionDigits: 3 });

  function drawCurve() {
    const target = $('[data-role="curve"]'); target.replaceChildren();
    const latest = [...local.observations].reverse().find(row => row.metric === 'retention_curve' && Array.isArray(row.series));
    if (!latest) return;
    const variant = local.variants.find(value => value.variant_id === latest.variant_id);
    node('h3', 'Reported retention curve', target);
    node('p', `${variant ? label(variant) : 'Captured variant'} · ${latest.window} · ${latest.platform}`, target).className = 'hint';
    const points = latest.series, width = 640, height = 180, xMax = Math.max(1, ...points.map(point => point.seconds)), yMax = Math.max(100, ...points.map(point => point.percent));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Imported retention percentages over video time'); svg.style.width = '100%';
    const line = document.createElementNS(svg.namespaceURI, 'polyline');
    line.setAttribute('fill', 'none'); line.setAttribute('stroke', '#087d76'); line.setAttribute('stroke-width', '3');
    line.setAttribute('points', points.map(point => `${35 + point.seconds / xMax * (width - 50)},${10 + (1 - point.percent / yMax) * (height - 40)}`).join(' '));
    svg.append(line);
    for (const [x, y, content] of [[2, 15, `${yMax}%`], [2, height - 30, '0%'], [35, height - 5, '0s'], [width - 45, height - 5, `${xMax}s`]]) {
      const mark = document.createElementNS(svg.namespaceURI, 'text'); mark.setAttribute('x', String(x)); mark.setAttribute('y', String(y)); mark.setAttribute('font-size', '12'); mark.textContent = content; svg.append(mark);
    }
    target.append(svg);
    node('p', 'A rise may reflect revisiting or confusion. The curve alone cannot establish satisfaction or causation.', target).className = 'hint';
  }
  function render() {
    const variants = local.variants.map(variant => [variant.variant_id, label(variant)]);
    for (const select of panel.querySelectorAll('[data-field="variant_id"], [data-compare="left_variant_id"], [data-compare="right_variant_id"]')) options(select, variants);
    const metricChoices = Object.entries(local.metrics).map(([key, value]) => [key, value.label]);
    options($('[data-field="metric"]'), metricChoices);
    options($('[data-compare="metric"]'), metricChoices.filter(([key]) => key !== 'retention_curve'));
    $('[data-role="summary"]').textContent = `${local.variants.length} captured export variants · ${local.observations.length} imported observations. Values are never supplied by the model.`;
    $('[data-action="import"]').disabled = !variants.length;
    $('[data-action="compare"]').disabled = variants.length < 2;
    const target = $('[data-role="observations"]'); target.replaceChildren();
    if (!local.observations.length) node('p', 'No platform observations have been imported. There is no retention winner to report.', target).className = 'hint';
    else {
      node('h3', 'Recent imported observations', target);
      const wrapper = node('div', null, target); wrapper.style.overflowX = 'auto';
      const table = node('table', null, wrapper), header = node('tr', null, node('thead', null, table));
      for (const heading of ['Export', 'Platform', 'Age', 'Metric', 'Reported value', 'Observed at']) node('th', heading, header);
      const body = node('tbody', null, table);
      for (const row of [...local.observations].reverse().slice(0, 50)) {
        const variant = local.variants.find(value => value.variant_id === row.variant_id), line = node('tr', null, body);
        for (const cell of [variant?.title || variant?.artwork?.title || 'Captured export', row.platform, `${row.window} (${safeNumber(row.age_hours)}h)`, local.metrics[row.metric]?.label || row.metric,
          row.series ? `${row.series.length} curve points` : `${safeNumber(row.value)}${row.value == null ? '' : row.unit === 'percent' ? '%' : row.unit === 'seconds' ? 's' : ''}`, new Date(row.observed_at).toLocaleString()]) node('td', cell, line);
      }
      node('p', 'Definitions, numerator/denominator availability and report provenance are retained in the downloaded data.', target).className = 'hint';
    }
    drawCurve();
    drawComparisons();
  }
  function drawComparisons() {
    const target = $('[data-role="saved-comparisons"]'); target.replaceChildren();
    if (!local.comparisons.length) return;
    node('h3', 'Saved comparisons', target);
    for (const comparison of local.comparisons.slice(0, 30)) {
      const card = node('article', null, target); card.className = 'result-card';
      const title = comparison.status === 'comparable' ? 'Comparable observations' : comparison.status === 'confounded' ? 'Several conditions changed' : 'Insufficient comparable data';
      node('strong', title, card);
      const left = local.variants.find(value => value.variant_id === comparison.left_variant_id), right = local.variants.find(value => value.variant_id === comparison.right_variant_id);
      node('p', `${left ? label(left) : 'First export'} ↔ ${right ? label(right) : 'Second export'}`, card);
      node('p', `Saved ${new Date(comparison.evaluated_at).toLocaleString()} · ${comparison.metric} · ${comparison.window} · ${comparison.platform}`, card).className = 'hint';
      if (comparison.stale) node('p', 'The captured variants or imported observations changed after this comparison. Run it again for current data.', card).className = 'quality-warning';
      if (comparison.observed_leader) node('p', 'One variant consistently led in these matched observations. This is descriptive and does not establish a causal winner.', card);
      else node('p', 'No preferred variant is selected from these observations.', card);
      node('p', `First: ${safeNumber(comparison.summary?.left_mean)} · Second: ${safeNumber(comparison.summary?.right_mean)} · ${comparison.matched_pairs?.length || 0} usable matched pairs`, card);
      const notes = node('ul', null, card);
      for (const note of [...(comparison.reasons || []), ...(comparison.confounds || []), ...(comparison.suggestions || [])]) node('li', note, notes);
    }
  }
  async function refresh() {
    const projectId = getProject()?.id, epoch = ++local.epoch;
    local.controller?.abort(); local.controller = new AbortController();
    panel.hidden = !projectId;
    if (!projectId) { local.projectId = null; return; }
    if (local.projectId !== projectId) {
      local.projectId = projectId; local.variants = []; local.observations = []; local.comparisons = [];
      $('[data-role="comparison"]').replaceChildren(); $('[data-field="file"]').value = '';
    }
    $('[data-role="download"]').href = `${projectPath()}/export`;
    $('[data-role="template"]').href = `${projectPath()}/template.csv`;
    status('Loading saved exports and observations…');
    try {
      const result = await api(projectPath(), { signal: local.controller.signal });
      if (!active(projectId, epoch)) return;
      local.variants = result.variants || []; local.observations = result.observations || []; local.comparisons = result.comparisons || []; local.metrics = result.metrics || {};
      render(); status(result.note || 'Only imported observations are shown.');
    } catch (caught) { if (active(projectId, epoch) && !local.controller.signal.aborted) error(caught); }
  }
  async function action(button, work) {
    if (!getProject()?.id) return;
    button.disabled = true;
    try { await work(); } catch (caught) { error(caught); } finally { button.disabled = false; }
  }
  $('[data-action="refresh"]').addEventListener('click', () => refresh());
  $('[data-action="capture"]').addEventListener('click', event => action(event.currentTarget, async () => {
    const projectId = getProject().id;
    await api(`${projectPath()}/capture`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (getProject()?.id === projectId) await refresh();
  }));
  $('[data-action="import"]').addEventListener('click', event => action(event.currentTarget, async () => {
    const projectId = getProject().id, file = $('[data-field="file"]').files[0];
    if (!file || file.size > 1024 * 1024) throw new Error('Choose a JSON or CSV report no larger than 1 MB.');
    const defaults = {};
    for (const key of ['variant_id', 'platform', 'window', 'publication_id', 'pair_id', 'metric', 'definition', 'source', 'denominator_definition', 'trial_reel', 'variant_role']) {
      const value = $(`[data-field="${key}"]`).value.trim(); if (value) defaults[key] = value;
    }
    for (const key of ['published_at', 'observed_at']) { const value = $(`[data-field="${key}"]`).value; if (value) defaults[key] = new Date(value).toISOString(); }
    const columns = {};
    for (const field of panel.querySelectorAll('[data-map]')) if (field.value.trim()) columns[field.dataset.map] = field.value.trim();
    const valueColumn = $('[data-field="value-column"]').value.trim(); if (valueColumn) columns.value = valueColumn;
    const result = await api(`${projectPath()}/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: /\.csv$/i.test(file.name) ? 'csv' : 'json', data: await file.text(), mapping: { columns, defaults } }) });
    if (getProject()?.id !== projectId) return;
    await refresh(); status(`${result.added} observations added; ${result.duplicates} duplicate rows retained without overwriting.`);
  }));
  $('[data-action="compare"]').addEventListener('click', event => action(event.currentTarget, async () => {
    const projectId = getProject().id, request = {};
    for (const field of panel.querySelectorAll('[data-compare]')) request[field.dataset.compare] = field.value;
    request.notes = $('[data-role="comparison-notes"]').value;
    request.confounds = $('[data-role="conditions-differ"]').checked ? ['Audience or publication conditions differed.'] : [];
    const result = await api(`${projectPath()}/compare`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
    if (getProject()?.id !== projectId) return;
    local.comparisons = [result, ...local.comparisons.filter(item => item.comparison_id !== result.comparison_id)]; drawComparisons();
    const target = $('[data-role="comparison"]'); target.replaceChildren();
    node('h3', result.status === 'comparable' ? 'Comparable observations' : result.status === 'confounded' ? 'Several conditions changed' : 'Insufficient comparable data', target);
    if (result.observed_leader) {
      const variant = local.variants.find(value => value.variant_id === result.observed_leader);
      node('p', `The consistent observed leader is ${variant ? label(variant) : 'the selected export'}. This is descriptive, not a proven causal winner.`, target);
    } else node('p', 'No preferred variant is selected from these observations.', target);
    node('p', `First: ${safeNumber(result.summary?.left_mean)} · Second: ${safeNumber(result.summary?.right_mean)} · ${result.matched_pairs?.length || 0} usable matched pairs`, target);
    const notes = node('ul', null, target);
    for (const note of [...(result.reasons || []), ...(result.confounds || []), ...(result.suggestions || [])]) node('li', note, notes);
    node('p', result.heuristics?.label || 'Internal heuristics are not platform rules.', target).className = 'hint';
  }));
  return { refresh, destroy() { local.epoch++; local.controller?.abort(); panel.remove(); } };
}
