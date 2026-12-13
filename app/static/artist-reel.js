// Artist reel: one Short that presents up to four paintings by the same artist.
// The project's own image is painting 1 and opens the clip; each painting added
// here is analyzed like it. The story flow then writes one story across them,
// and the export cuts from painting to painting.
export function mountArtistReel(host, { api, getProject, runBusy = (_button, _text, action) => action(), onSaved = () => {} }) {
  const panel = document.createElement('details');
  panel.className = 'artist-reel'; panel.id = 'artist-reel'; panel.hidden = true;
  panel.innerHTML = `<summary>Artist reel <span data-role="badge" class="readiness-badge"></span></summary>
    <p class="hint">Present up to three more paintings by the same artist in this Short. This project's image is painting 1 and opens the clip. Add the paintings before writing the story (Story brief, then Narration): adding or removing one retires the current script.</p>
    <ol class="reel-list" id="reel-list"></ol>
    <form class="reel-form" id="reel-form">
      <label class="reel-file">Painting image (JPG, PNG, WebP)<input id="reel-file" type="file" accept="image/jpeg,image/png,image/webp" required /></label>
      <label>Title<input id="reel-title" type="text" maxlength="200" autocomplete="off" required /></label>
      <label>Year (optional)<input id="reel-year" type="text" maxlength="40" autocomplete="off" /></label>
      <label class="checkbox"><input id="reel-rights" type="checkbox" required /> <span>I have the rights or a suitable license to use this image</span></label>
      <div class="action-row"><button type="submit" id="reel-add" class="secondary-btn">Add painting</button>
        <span class="hint" data-role="status" role="status"></span></div>
    </form>`;
  host.append(panel);
  const $ = (selector) => panel.querySelector(selector);

  function item(painting, number, project) {
    const row = document.createElement('li'); row.className = 'reel-item'; row.dataset.painting = painting.id;
    const image = document.createElement('img'); image.alt = painting.title; image.loading = 'lazy';
    image.src = painting.id === 'p1' ? project.files?.image || '' : painting.image_url;
    const text = document.createElement('div'); text.className = 'reel-text';
    const title = document.createElement('strong'); title.textContent = `${number}. ${painting.title}${painting.year ? ` (${painting.year})` : ''}`;
    const detail = document.createElement('span'); detail.className = 'hint';
    const regions = (count) => `${count} ${count === 1 ? 'region' : 'regions'}`;
    detail.textContent = painting.id === 'p1' ? `Opens the clip · ${regions(painting.region_count)}` : `${regions(painting.regions.length)} · analyzed by ${painting.provider}`;
    text.append(title, detail);
    if (painting.source?.url) {
      const link = document.createElement('a'); link.href = painting.source.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.textContent = painting.source.title; text.append(link);
    } else if (painting.id !== 'p1') {
      const missing = document.createElement('span'); missing.className = 'hint'; missing.textContent = 'No article found: add a source for it in the evidence panel.'; text.append(missing);
    }
    row.append(image, text);
    if (painting.id !== 'p1') {
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'secondary-btn'; remove.dataset.remove = painting.id;
      remove.textContent = 'Remove'; remove.setAttribute('aria-label', `Remove ${painting.title}`);
      remove.onclick = async () => {
        const current = getProject(); if (!current) return;
        try { onSaved(await runBusy(remove, 'Removing…', () => api(`/api/projects/${current.id}/reel/paintings/${painting.id}`, { method: 'DELETE' }))); }
        catch (_) { /* runBusy already reported the error. */ }
      };
      row.append(remove);
    }
    return row;
  }

  function refresh() {
    const project = getProject();
    const reel = project?.reel;
    panel.hidden = !project?.image_filename || !reel;
    if (panel.hidden) return;
    const list = $('#reel-list'); list.replaceChildren();
    const paintings = [{ ...reel.main }, ...reel.paintings];
    paintings.forEach((painting, index) => list.append(item(painting, index + 1, project)));
    $('[data-role="badge"]').textContent = reel.paintings.length ? `${paintings.length} paintings` : 'off';
    $('[data-role="badge"]').dataset.state = reel.paintings.length ? 'ok' : 'info';
    const analyzed = Number(reel.main.region_count) > 0, full = paintings.length >= reel.limit;
    for (const field of $('#reel-form').querySelectorAll('input, button')) field.disabled = !analyzed || full;
    $('[data-role="status"]').textContent = !analyzed ? 'Analyze painting 1 first (Research & analyze).' : full ? `A reel shows at most ${reel.limit} paintings.` : '';
  }

  $('#reel-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const project = getProject(); const file = $('#reel-file').files[0];
    if (!project || !file) return;
    const form = new FormData();
    form.append('file', file); form.append('title', $('#reel-title').value.trim()); form.append('year', $('#reel-year').value.trim());
    form.append('rights_confirmed', $('#reel-rights').checked ? 'true' : 'false');
    try {
      const updated = await runBusy($('#reel-add'), 'Analyzing the painting…', () => api(`/api/projects/${project.id}/reel/paintings`, { method: 'POST', body: form }));
      $('#reel-form').reset();
      onSaved(updated);
    } catch (_) { /* runBusy already reported the error. */ }
  });
  return { refresh, destroy() { panel.remove(); } };
}
