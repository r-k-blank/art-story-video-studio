// Shorts readiness: shows the local retention checks for the current edit.
// Findings are internal heuristics; none of them blocks the export.
export function mountShortsReadiness(host, { api, getProject, getOptions = () => ({}), onSeek = () => {} }) {
  const panel = document.createElement('details');
  panel.className = 'shorts-readiness'; panel.id = 'shorts-readiness'; panel.hidden = true;
  panel.innerHTML = `<summary>Shorts readiness <span data-role="badge" class="readiness-badge"></span></summary>
    <p class="hint" data-role="heuristic"></p>
    <ul class="readiness-list" data-role="findings"></ul>
    <p class="hint" data-role="insufficient" hidden></p>
    <div class="action-row"><button type="button" data-action="recheck" class="secondary-btn">Check again</button></div>`;
  host.append(panel);
  const $ = (selector) => panel.querySelector(selector);
  const local = { epoch: 0, controller: null };

  function draw(report) {
    const list = $('[data-role="findings"]');
    list.replaceChildren();
    const { warnings = 0, notes = 0 } = report.summary || {};
    $('[data-role="badge"]').textContent = warnings ? `${warnings} to review` : notes ? `${notes} note${notes === 1 ? '' : 's'}` : 'ready';
    $('[data-role="badge"]').dataset.state = warnings ? 'warning' : 'ok';
    $('[data-role="heuristic"]').textContent = report.heuristic || '';
    for (const finding of report.findings || []) {
      const item = document.createElement('li');
      item.className = `readiness-${finding.severity}`;
      item.dataset.findingId = finding.id;
      const text = document.createElement('span'); text.textContent = finding.message; item.append(text);
      if (Number.isFinite(finding.start_seconds)) {
        const seek = document.createElement('button');
        seek.type = 'button'; seek.className = 'secondary-btn readiness-seek';
        seek.textContent = `Show ${finding.start_seconds.toFixed(1)} s`;
        seek.onclick = () => onSeek(finding.start_seconds);
        item.prepend(seek);
      }
      list.append(item);
    }
    if (!(report.findings || []).length) {
      const item = document.createElement('li'); item.className = 'readiness-ok';
      item.textContent = 'No timing, loop or framing risks found by the local checks. Watch the preview once without sound before publishing.';
      list.append(item);
    }
    const insufficient = $('[data-role="insufficient"]');
    insufficient.hidden = !(report.insufficient || []).length;
    insufficient.textContent = (report.insufficient || []).join(' ');
  }

  async function refresh() {
    const project = getProject(); const epoch = ++local.epoch;
    local.controller?.abort(); local.controller = new AbortController();
    panel.hidden = !project;
    if (!project) return;
    const options = getOptions();
    const query = new URLSearchParams({ use_music: String(options.useMusic !== false), burn_captions: String(options.burnCaptions !== false) });
    try {
      const report = await api(`/api/projects/${project.id}/retention-lint?${query}`, { signal: local.controller.signal });
      if (epoch === local.epoch && getProject()?.id === project.id) draw(report);
    } catch (error) {
      if (error.name !== 'AbortError' && epoch === local.epoch) {
        $('[data-role="badge"]').textContent = 'unavailable';
        $('[data-role="findings"]').replaceChildren();
        $('[data-role="heuristic"]').textContent = error.message || 'The readiness checks could not run.';
      }
    }
  }
  $('[data-action="recheck"]').onclick = refresh;
  return { refresh, destroy() { local.epoch++; local.controller?.abort(); panel.remove(); } };
}
