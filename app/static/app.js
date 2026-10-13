const state = { project: null, activeBeatIndex: 0, previewPlaying: false, previewTime: 0, animFrameId: null, musicLibrary: [], previewImage: null, previewImageUrl: '' };
const $ = (selector, root = document) => root.querySelector(selector);

function escapeHtml(value = '') {
  return String(value).replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]));
}

function notify(message, type = 'info') {
  const alertsContainer = $('#alerts');
  if (!alertsContainer) return;
  const alert = document.createElement('div');
  alert.className = `alert ${type}`;
  alert.textContent = message;
  alertsContainer.replaceChildren(alert);

  if (type !== 'error') {
    setTimeout(() => {
      if (alert.parentNode === alertsContainer) {
        alert.remove();
      }
    }, 5000);
  }
}

async function api(url, options = {}) {
  const customKey = localStorage.getItem('gemini_api_key');
  if (customKey) {
    options.headers = options.headers || {};
    if (options.headers instanceof Headers) {
      options.headers.set('X-Gemini-API-Key', customKey.trim());
    } else {
      options.headers['X-Gemini-API-Key'] = customKey.trim();
    }
  }
  const response = await fetch(url, options);
  const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
  if (!response.ok) throw new Error(body?.detail || `Request failed (${response.status})`);
  return body;
}

async function withBusy(button, busyText, action) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  try { return await action(); }
  catch (error) { notify(error.message, 'error'); throw error; }
  finally { button.textContent = original; hydrateControls(); }
}

function fileUrl(value) { return value || ''; }

function setMediaSrc(element, url) {
  if (!element) return;
  if (url) {
    const fullUrl = url.includes('?v=') ? url : `${url}?v=${Date.now()}`;
    const currentRaw = element.getAttribute('data-raw-src');
    if (currentRaw !== fullUrl) {
      element.setAttribute('data-raw-src', fullUrl);
      element.src = fullUrl;
      if (typeof element.load === 'function') {
        element.load();
      }
    }
  } else {
    element.removeAttribute('src');
    element.removeAttribute('data-raw-src');
    if (typeof element.load === 'function') {
      element.load();
    }
  }
}

function hydrateControls() {
  const p = state.project;
  const hasImage = Boolean(p?.files?.image);
  const hasAnalysis = Boolean(p?.analysis && p?.research);
  const approved = p?.package?.status === 'editor_approved';
  const hasAudio = Boolean(p?.files?.audio);
  $('#research-button').disabled = !hasImage;
  $('#package-button').disabled = !hasAnalysis;
  $('#captions-button').disabled = !hasAudio;
  $('#render-button').disabled = !(approved && hasAudio);

  const captionWrapper = $('#caption-settings-wrapper');
  if (captionWrapper) {
    captionWrapper.style.display = $('#burn-captions')?.checked ? 'block' : 'none';
  }

  if (p?.caption_settings?.position && $('#caption-position')) {
    $('#caption-position').value = p.caption_settings.position;
  }
  if (p?.caption_settings?.size && $('#caption-size')) {
    $('#caption-size').value = p.caption_settings.size;
  }
  if (p?.caption_settings?.style && $('#caption-style')) {
    $('#caption-style').value = p.caption_settings.style;
  }
  if (p?.editing_settings?.quality && $('#editing-quality')) {
    $('#editing-quality').value = p.editing_settings.quality;
  }
  if (p?.editing_settings?.sync_mode && $('#edit-sync-mode')) {
    $('#edit-sync-mode').value = p.editing_settings.sync_mode;
  }
  updateEditSyncControls();
}

function updateEditSyncControls() {
  const mode = $('#edit-sync-mode')?.value || 'hybrid';
  const checkbox = $('#auto-edit-plan');
  const hint = $('#edit-sync-hint');
  if (checkbox) {
    checkbox.disabled = mode !== 'regenerate';
    checkbox.checked = mode === 'regenerate';
  }
  if (hint) {
    hint.textContent = mode === 'regenerate'
      ? 'Creates a completely new shot order, timing, framing and movement plan from the word-aligned voice.'
      : mode === 'keep_original'
        ? 'Keeps every original editorial decision and only scales the complete timeline to the real voice duration.'
        : 'Preserves the original shot order, zoom and movement, then snaps shot boundaries to the real spoken phrases.';
  }
}

async function loadMusicLibrary() {
  const select = $('#music-library-select');
  const status = $('#music-library-status');
  if (!select) return;
  try {
    const library = await api('/api/music-library');
    state.musicLibrary = library.tracks || [];
    select.innerHTML = `<option value="">Choose a track (${state.musicLibrary.length})</option>` + state.musicLibrary
      .map((track) => `<option value="${escapeHtml(track.relative_path)}">${escapeHtml(track.name)}${track.duration_seconds ? ` - ${Math.round(track.duration_seconds)}s` : ''}</option>`)
      .join('');
    if (status) status.textContent = library.available
      ? `${state.musicLibrary.length} local tracks available from ${library.path}`
      : `Music folder not found: ${library.path}`;
  } catch (error) {
    select.innerHTML = '<option value="">Music library unavailable</option>';
    if (status) status.textContent = error.message;
  }
}

function resetToNewProject() {
  state.project = null;
  localStorage.removeItem('art-story-video-project-id');

  const form = $('#project-form');
  if (form) {
    form.reset();
    if (form.elements.artist) form.elements.artist.value = '';
    if (form.elements.artwork_title) form.elements.artwork_title.value = '';
    if (form.elements.manual_notes) form.elements.manual_notes.value = '';
    if (form.elements.requested_seconds) form.elements.requested_seconds.value = '60';
    if (form.elements.format) form.elements.format.value = 'vertical';
    if (form.elements.image_rights_confirmed) form.elements.image_rights_confirmed.checked = false;

    const submitBtn = $('button[type="submit"]', form);
    if (submitBtn) submitBtn.textContent = 'Create project';
  }

  $('#workspace').hidden = true;
  $('#research-results').hidden = true;
  $('#package-results').hidden = true;
  $('#render-results').hidden = true;

  setMediaSrc($('#image-preview'), '');
  $('#image-preview').hidden = true;
  setMediaSrc($('#audio-preview'), '');
  $('#audio-preview').hidden = true;
  setMediaSrc($('#music-preview'), '');
  $('#music-preview').hidden = true;

  $('#image-upload-label').textContent = 'Choose image';
  $('#audio-upload-label').textContent = 'Upload MP3, WAV, M4A…';
  $('#music-upload-label').textContent = 'Upload selected track';

  hydrateControls();
  loadRecentProjects();
  $('#project-panel').scrollIntoView({ behavior: 'smooth' });
  notify('Form cleared! Enter new project details to start from scratch.', 'info');
}

const startFreshBtn = $('#start-fresh-btn');
if (startFreshBtn) {
  startFreshBtn.addEventListener('click', resetToNewProject);
}

const workspaceNewBtn = $('#workspace-new-btn');
if (workspaceNewBtn) {
  workspaceNewBtn.addEventListener('click', resetToNewProject);
}

const workspaceDeleteBtn = $('#workspace-delete-btn');
if (workspaceDeleteBtn) {
  workspaceDeleteBtn.addEventListener('click', async () => {
    if (!state.project?.id) return;
    const projName = `${state.project.artist}${state.project.artwork_title ? ' — ' + state.project.artwork_title : ''}`;
    if (!confirm(`Are you sure you want to delete project "${projName}" permanently?`)) return;

    try {
      await withBusy(workspaceDeleteBtn, 'Deleting…', () => api(`/api/projects/${state.project.id}`, { method: 'DELETE' }));
      notify(`Project "${projName}" deleted successfully.`, 'success');
      resetToNewProject();
    } catch (_) {}
  });
}

function setProject(project, preserveScroll = true) {
  const currentScrollTop = window.scrollY;
  state.project = project;
  localStorage.setItem('art-story-video-project-id', project.id);
  $('#workspace').hidden = false;
  $('#project-name').textContent = `${project.artist}${project.artwork_title ? ` — ${project.artwork_title}` : ''}`;
  $('#project-id').textContent = `Project ${project.id.slice(0, 8)}`;

  // Sync project data into the step 1 form
  const form = $('#project-form');
  if (form) {
    if (form.elements.artist) form.elements.artist.value = project.artist || '';
    if (form.elements.artwork_title) form.elements.artwork_title.value = project.artwork_title || '';
    if (form.elements.requested_seconds) form.elements.requested_seconds.value = String(project.requested_seconds || 60);
    if (form.elements.format) form.elements.format.value = project.format || 'vertical';
    if (form.elements.manual_notes) form.elements.manual_notes.value = project.manual_notes || '';
    if (form.elements.image_rights_confirmed) form.elements.image_rights_confirmed.checked = Boolean(project.image_rights_confirmed);

    const submitBtn = $('button[type="submit"]', form);
    if (submitBtn) submitBtn.textContent = 'Save / Update project settings';
  }

  const wsDurInput = $('#workspace-duration-input');
  if (wsDurInput) wsDurInput.value = String(project.requested_seconds || 60);

  $('#vision-model').placeholder = 'moondream';
  $('#text-model').placeholder = 'qwen2.5:3b';
  $('#image-preview').hidden = !project.files.image;
  setMediaSrc($('#image-preview'), project.files.image);
  $('#audio-preview').hidden = !project.files.audio;
  setMediaSrc($('#audio-preview'), project.files.audio);
  $('#music-preview').hidden = !project.files.music;
  setMediaSrc($('#music-preview'), project.files.music);
  $('#image-upload-label').textContent = project.image_filename || 'Choose image';
  $('#audio-upload-label').textContent = project.audio_filename || 'Upload MP3, WAV, M4A…';
  $('#music-upload-label').textContent = project.music_source_name || project.music_filename || 'Upload selected track';
  const researchDownload = $('#research-download'); researchDownload.hidden = !project.research; researchDownload.href = `/api/projects/${project.id}/files/research.json`;
  const packageDownload = $('#package-download'); packageDownload.hidden = !project.package; packageDownload.href = `/api/projects/${project.id}/files/package.json`;
  renderResearch(project);
  renderPackage(project);
  renderOutput(project);
  hydrateControls();
  loadRecentProjects();

  if (preserveScroll && currentScrollTop > 0) {
    requestAnimationFrame(() => {
      window.scrollTo({ top: currentScrollTop, behavior: 'instant' });
    });
  }
}

function renderResearch(project) {
  const target = $('#research-results');
  if (!project.research && !project.analysis) { target.hidden = true; return; }
  target.hidden = false;
  const sourceHtml = (project.research?.sources || []).map((source) => `<article class="source"><a href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">${escapeHtml(source.title)} ↗</a><p>${escapeHtml(source.summary)}</p></article>`).join('') || '<p>No source extract found. Verify facts manually before writing historical claims.</p>';
  const analysis = project.analysis?.result || {};
  const regions = analysis.regions || [];
  const regionsHtml = regions.length ? `<article class="result-card"><h3>Verified focal regions</h3><p class="hint">Semantic suggestions refined with local saliency, face detection, and format-safe crops.</p><div class="region-list">${regions.map((region) => `<div class="region-item"><strong>${escapeHtml(region.label)}</strong><span>${Math.round(Number(region.confidence || 0) * 100)}% · ${escapeHtml(region.source || '')}</span></div>`).join('')}</div></article>` : '';
  const heatmapHtml = project.files?.analysis_heatmap ? `<article class="result-card"><h3>Local attention heatmap</h3><img class="art-preview" src="${escapeHtml(project.files.analysis_heatmap)}" alt="Detected visual attention heatmap" /><p class="hint">Warm areas contributed to the automatically refined focal points.</p></article>` : '';
  target.innerHTML = `<div class="research-grid"><article class="result-card"><h3>Factual research sources</h3>${sourceHtml}</article><article class="result-card"><h3>What the model can see</h3><p><strong>Subjects:</strong> ${escapeHtml((analysis.visible_subjects || []).join(', '))}</p><p><strong>Composition:</strong> ${escapeHtml(analysis.composition || '')}</p><p><strong>Palette & light:</strong> ${escapeHtml(analysis.palette_and_light || '')}</p><p><strong>Style observations:</strong></p><ul>${(analysis.style_observations || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul><p><strong>Details to verify before using as facts:</strong></p><ul>${(analysis.details_to_verify || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul></article>${heatmapHtml}${regionsHtml}</div>`;
}

function beatRow(beat = {}, index = 0, totalBeatsCount = 1, defaultTotalDuration = 60) {
  const row = document.createElement('div');
  row.className = `beat-row ${index === state.activeBeatIndex ? 'active-beat' : ''}`;
  // Keep semantic/director metadata attached to the beat itself. An index-based
  // lookup after a reorder can make one shot inherit another shot's metadata.
  row._beatSource = { ...beat };
  row.dataset.index = index;
  row.dataset.regionId = beat.region_id || '';
  row.dataset.regionConfidence = beat.region_confidence ?? '';
  row.dataset.narrationExcerpt = beat.narration_excerpt || '';
  row.dataset.mappingReason = beat.mapping_reason || '';
  row.dataset.timingSource = beat.timing_source || '';
  row.dataset.hookRegionId = beat.hook_region_id || '';
  row.dataset.hookX = beat.hook_x ?? '';
  row.dataset.hookY = beat.hook_y ?? '';
  row.dataset.hookZoom = beat.hook_zoom ?? '';
  row.dataset.pathFromX = beat.path_from_x ?? '';
  row.dataset.pathFromY = beat.path_from_y ?? '';
  row.dataset.shotSize = beat.shot_size || '';
  row.dataset.transition = beat.transition || '';

  const currentZoom = Number(beat.zoom || 1.8);
  const currentInstruction = beat.edit_instruction || 'zoom_in';
  const movementOptions = [
    ['hook_reveal', 'Opening hook reveal'],
    ['slow_push', 'Slow cinematic push'],
    ['micro_push', 'Subtle detail push'],
    ['ambient_drift', 'Gentle living frame'],
    ['continuous_reframe', 'Continuous reframe'],
    ['guided_pan', 'Guided pan to detail'],
    ['action_track', 'Track a visual action'],
    ['motivated_cut', 'Motivated hard cut'],
    ['detail_cut', 'Instant macro detail'],
    ['slow_pullback', 'Slow context pullback'],
  ];
  const instructionAliases = {
    zoom_in: 'slow_push', smooth_focus: 'continuous_reframe', cut_closeup: 'detail_cut',
    pull_back: 'slow_pullback', zoom_out: 'slow_pullback', pan: 'guided_pan', hold: 'ambient_drift',
  };
  const selectedInstruction = movementOptions.some(([value]) => value === currentInstruction)
    ? currentInstruction : (instructionAliases[currentInstruction] || 'continuous_reframe');
  const movementHtml = movementOptions
    .map(([value, label]) => `<option value="${value}" ${selectedInstruction === value ? 'selected' : ''}>${label}</option>`)
    .join('');

  let startSec = parseFloat(beat.start_seconds);
  let endSec = parseFloat(beat.end_seconds);

  if (isNaN(startSec) || isNaN(endSec) || endSec <= startSec) {
    startSec = (index * defaultTotalDuration) / Math.max(1, totalBeatsCount);
    endSec = ((index + 1) * defaultTotalDuration) / Math.max(1, totalBeatsCount);
  }

  row.innerHTML = `
    <label>Start (s)
      <input data-field="start_seconds" type="number" min="0" max="600" step="0.1" value="${startSec.toFixed(1)}" />
    </label>
    <label>End (s)
      <input data-field="end_seconds" type="number" min="0" max="600" step="0.1" value="${endSec.toFixed(1)}" />
    </label>
    <label>Focus
      <input data-field="focus_label" value="${escapeHtml(beat.focus_label || '')}" placeholder="e.g. face / details" />
    </label>
    <label>X (0–1)
      <input data-field="x" type="number" min="0" max="1" step=".01" value="${Number(beat.x ?? .5).toFixed(2)}" />
    </label>
    <label>Y (0–1)
      <input data-field="y" type="number" min="0" max="1" step=".01" value="${Number(beat.y ?? .5).toFixed(2)}" />
    </label>
    <label>Zoom Level
      <input data-field="zoom" type="number" min="1" max="5" step="0.01" value="${currentZoom.toFixed(2)}" title="Exact zoom; values above 3x work best with high-resolution artwork" />
    </label>
    <label>Camera Movement
      <select data-field="edit_instruction">
        ${movementHtml}
      </select>
    </label>
    <button type="button" class="remove-beat">Remove</button>
    ${beat.narration_excerpt ? `<div class="beat-narration"><strong>Narration:</strong> “${escapeHtml(beat.narration_excerpt)}”<span>${escapeHtml(beat.mapping_reason || 'Matched to this visible detail at the spoken timestamp.')}</span></div>` : ''}
  `;

  row.addEventListener('click', (e) => {
    if (e.target.tagName !== 'BUTTON') {
      state.activeBeatIndex = index;
      reindexBeats();
      updateFocalMapPins();
      drawCanvasPreviewFrame(state.previewTime);
    }
  });

  row.querySelectorAll('input, select').forEach((input) => {
    input.addEventListener('input', () => {
      updateFocalMapPins();
      drawCanvasPreviewFrame(state.previewTime);
    });
  });

  $('.remove-beat', row).addEventListener('click', () => {
    row.remove();
    state.activeBeatIndex = Math.max(0, state.activeBeatIndex - 1);
    reindexBeats();
    updateFocalMapPins();
    drawCanvasPreviewFrame(state.previewTime);
  });

  return row;
}

function readBeatRow(row, fallbackEnd = 0) {
  return {
    ...(row._beatSource || {}),
    start_seconds: Number($('[data-field="start_seconds"]', row)?.value || 0),
    end_seconds: Number($('[data-field="end_seconds"]', row)?.value || fallbackEnd),
    focus_label: $('[data-field="focus_label"]', row)?.value || 'Focus Point',
    x: Number($('[data-field="x"]', row)?.value || 0.5),
    y: Number($('[data-field="y"]', row)?.value || 0.5),
    zoom: Number($('[data-field="zoom"]', row)?.value || 1.8),
    edit_instruction: $('[data-field="edit_instruction"]', row)?.value || 'continuous_reframe',
    region_id: row.dataset.regionId || undefined,
    region_confidence: row.dataset.regionConfidence ? Number(row.dataset.regionConfidence) : undefined,
    narration_excerpt: row.dataset.narrationExcerpt || undefined,
    mapping_reason: row.dataset.mappingReason || undefined,
    timing_source: row.dataset.timingSource || undefined,
    hook_region_id: row.dataset.hookRegionId || undefined,
    hook_x: row.dataset.hookX ? Number(row.dataset.hookX) : undefined,
    hook_y: row.dataset.hookY ? Number(row.dataset.hookY) : undefined,
    hook_zoom: row.dataset.hookZoom ? Number(row.dataset.hookZoom) : undefined,
    path_from_x: row.dataset.pathFromX ? Number(row.dataset.pathFromX) : undefined,
    path_from_y: row.dataset.pathFromY ? Number(row.dataset.pathFromY) : undefined,
    shot_size: row.dataset.shotSize || undefined,
    transition: row.dataset.transition || undefined,
  };
}

function getCameraTimelineDuration() {
  const audioEl = $('#audio-preview');
  return (audioEl && audioEl.duration && !isNaN(audioEl.duration) && audioEl.duration > 0)
    ? audioEl.duration
    : (state.project?.audio_duration || state.project?.package?.recommended_seconds || state.project?.requested_seconds || 30);
}

function renderBeatList(beats, activeToken = '') {
  const beatList = $('#beat-list');
  if (!beatList) return;
  beatList.innerHTML = '';
  const totalDuration = getCameraTimelineDuration();
  state.activeBeatIndex = activeToken
    ? Math.max(0, beats.findIndex((beat) => beat._ui_token === activeToken))
    : Math.min(state.activeBeatIndex, Math.max(0, beats.length - 1));
  beats.forEach((beat, idx) => {
    const cleanBeat = { ...beat };
    delete cleanBeat._ui_token;
    const row = beatRow(cleanBeat, idx, beats.length || 1, totalDuration);
    if (beat._ui_token) row.dataset.uiToken = beat._ui_token;
    beatList.append(row);
  });
  reindexBeats();
  updateFocalMapPins();
  drawCanvasPreviewFrame(state.previewTime);
}

function insertCameraBeat(startValue, endValue) {
  const duration = getCameraTimelineDuration();
  const requestedStart = Number(startValue);
  const requestedEnd = Number(endValue);
  if (!Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) || requestedEnd <= requestedStart) {
    notify('Enter a valid interval: End must be after Start.', 'error');
    return false;
  }
  const start = Math.max(0, Math.min(duration - 0.1, requestedStart));
  const end = Math.max(start + 0.1, Math.min(duration, requestedEnd));

  const existing = [...document.querySelectorAll('.beat-row')]
    .map((row) => readBeatRow(row, duration))
    .sort((a, b) => Number(a.start_seconds) - Number(b.start_seconds));
  const host = existing.find((beat) => Number(beat.start_seconds) <= start && Number(beat.end_seconds) >= end)
    || existing.find((beat) => Number(beat.start_seconds) < end && Number(beat.end_seconds) > start)
    || existing[Math.max(0, state.activeBeatIndex)]
    || {};
  const token = `inserted-${Date.now()}`;
  const inserted = {
    ...host,
    _ui_token: token,
    start_seconds: Math.round(start * 10) / 10,
    end_seconds: Math.round(end * 10) / 10,
    focus_label: 'New detail focus',
    zoom: Math.max(1.4, Math.min(2.2, Number(host.zoom || 1.65))),
    edit_instruction: 'continuous_reframe',
    transition: 'motivated_cut',
    narration_excerpt: '',
    mapping_reason: 'Manually inserted at this exact timeline interval.',
    timing_source: 'manual-insert',
  };

  const result = [];
  const epsilon = 0.01;
  existing.forEach((beat) => {
    const beatStart = Number(beat.start_seconds);
    const beatEnd = Number(beat.end_seconds);
    if (beatEnd <= start + epsilon || beatStart >= end - epsilon) {
      result.push(beat);
      return;
    }
    // Local ripple edit: preserve both sides of an overlapped shot and never
    // shift shots outside the newly inserted interval.
    if (beatStart < start - epsilon) {
      result.push({ ...beat, end_seconds: Math.round(start * 10) / 10 });
    }
    if (beatEnd > end + epsilon) {
      result.push({
        ...beat,
        start_seconds: Math.round(end * 10) / 10,
        mapping_reason: beat.mapping_reason || 'Preserved remainder after a manual timeline insertion.',
      });
    }
  });
  result.push(inserted);
  result.sort((a, b) => Number(a.start_seconds) - Number(b.start_seconds));
  renderBeatList(result, token);
  notify(`Camera beat inserted at ${start.toFixed(1)}–${end.toFixed(1)}s. Only overlapping shots were split or trimmed.`, 'success');
  return true;
}

function reindexBeats() {
  document.querySelectorAll('.beat-row').forEach((row, idx) => {
    row.dataset.index = idx;
    row.classList.toggle('active-beat', idx === state.activeBeatIndex);
  });
}

function updateFocalMapPins() {
  const container = $('#focal-pins-container');
  const box = $('#focal-zoom-box');
  if (!container) return;

  container.innerHTML = '';
  const rows = [...document.querySelectorAll('.beat-row')];

  const regions = state.project?.analysis?.result?.regions || [];
  regions.filter((region) => region.id !== 'region-overview').forEach((region) => {
    const boundary = document.createElement('div');
    boundary.className = 'detected-region-boundary';
    boundary.style.left = `${Number(region.x || 0) * 100}%`;
    boundary.style.top = `${Number(region.y || 0) * 100}%`;
    boundary.style.width = `${Number(region.width || 0) * 100}%`;
    boundary.style.height = `${Number(region.height || 0) * 100}%`;
    boundary.title = `${region.label} · ${Math.round(Number(region.confidence || 0) * 100)}% confidence`;
    container.append(boundary);
  });

  rows.forEach((row, i) => {
    const x = parseFloat($('[data-field="x"]', row)?.value || 0.5);
    const y = parseFloat($('[data-field="y"]', row)?.value || 0.5);
    const pin = document.createElement('div');
    pin.className = `focal-pin ${i === state.activeBeatIndex ? 'active' : ''}`;
    pin.style.left = `${x * 100}%`;
    pin.style.top = `${y * 100}%`;
    pin.textContent = String(i + 1);
    pin.title = `Beat ${i + 1}: ${$('[data-field="focus_label"]', row)?.value || 'focus'}`;

    pin.addEventListener('click', (e) => {
      e.stopPropagation();
      state.activeBeatIndex = i;
      reindexBeats();
      updateFocalMapPins();
      drawCanvasPreviewFrame(state.previewTime);
    });

    container.append(pin);
  });

  if (rows[state.activeBeatIndex] && box) {
    const row = rows[state.activeBeatIndex];
    const x = parseFloat($('[data-field="x"]', row)?.value || 0.5);
    const y = parseFloat($('[data-field="y"]', row)?.value || 0.5);
    const zoom = parseFloat($('[data-field="zoom"]', row)?.value || 1.8);

    const image = $('#interactive-map-wrapper img');
    const imageAspect = image?.naturalWidth && image?.naturalHeight ? image.naturalWidth / image.naturalHeight : 1;
    const targetAspect = state.project?.format === 'horizontal' ? 16 / 9 : 9 / 16;
    const coverWidthFraction = imageAspect > targetAspect ? targetAspect / imageAspect : 1;
    const coverHeightFraction = imageAspect > targetAspect ? 1 : imageAspect / targetAspect;
    const widthPct = Math.min(100, (coverWidthFraction / zoom) * 100);
    const heightPct = Math.min(100, (coverHeightFraction / zoom) * 100);
    const leftPct = Math.max(0, Math.min(100 - widthPct, (x * 100) - (widthPct / 2)));
    const topPct = Math.max(0, Math.min(100 - heightPct, (y * 100) - (heightPct / 2)));

    box.style.width = `${widthPct}%`;
    box.style.height = `${heightPct}%`;
    box.style.left = `${leftPct}%`;
    box.style.top = `${topPct}%`;
    box.style.display = 'block';
  } else if (box) {
    box.style.display = 'none';
  }
}

function initInteractiveMap() {
  const mapWrapper = $('#interactive-map-wrapper');
  if (!mapWrapper) return;

  mapWrapper.addEventListener('click', (e) => {
    const rect = mapWrapper.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;

    const normX = Math.max(0.05, Math.min(0.95, clickX / rect.width));
    const normY = Math.max(0.05, Math.min(0.95, clickY / rect.height));

    const rows = [...document.querySelectorAll('.beat-row')];
    if (rows.length === 0) {
      const beatList = $('#beat-list');
      beatList.append(beatRow({ x: normX, y: normY, focus_label: 'Custom Focus Point' }, 0));
      state.activeBeatIndex = 0;
    } else {
      if (state.activeBeatIndex >= rows.length) state.activeBeatIndex = rows.length - 1;
      const row = rows[state.activeBeatIndex];
      $('[data-field="x"]', row).value = normX.toFixed(2);
      $('[data-field="y"]', row).value = normY.toFixed(2);
    }

    updateFocalMapPins();
    drawCanvasPreviewFrame(state.previewTime);
  });
}

function parseSrt(srtText = '') {
  if (!srtText) return [];
  const blocks = srtText.trim().split(/\n\s*\n/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2) {
      const timeLineIndex = lines.findIndex((l) => l.includes('-->'));
      if (timeLineIndex !== -1) {
        const timeMatch = lines[timeLineIndex].match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
        if (timeMatch) {
          const startSec = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseInt(timeMatch[3], 10) + parseInt(timeMatch[4], 10) / 1000;
          const endSec = parseInt(timeMatch[5], 10) * 3600 + parseInt(timeMatch[6], 10) * 60 + parseInt(timeMatch[7], 10) + parseInt(timeMatch[8], 10) / 1000;
          const text = lines.slice(timeLineIndex + 1).join(' ');
          cues.push({ startSec, endSec, text });
        }
      }
    }
  }
  return cues;
}

function previewCaptionAt(timeSec, isVertical) {
  const timedWords = Array.isArray(state.project?.captions?.words)
    ? state.project.captions.words
      .map((word) => ({ text: String(word.word || word.text || '').trim(), start: Number(word.start), end: Number(word.end) }))
      .filter((word) => word.text && Number.isFinite(word.start) && Number.isFinite(word.end))
      .sort((a, b) => a.start - b.start)
    : [];
  if (!timedWords.length) return null;
  const smallWords = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'and', 'or', 'but', 'with', 'for', 'at', 'by', 'as', 'from', 'into', 'her', 'his', 'its', 'this', 'that', 'is', 'was', 'are']);
  const maxWords = isVertical ? 4 : 5;
  const targetWords = isVertical ? 3 : 4;
  const maxCharacters = isVertical ? 29 : 44;
  const chunks = [];
  let current = [];
  const flush = () => { if (current.length) chunks.push(current); current = []; };
  timedWords.forEach((word) => {
    const previous = current[current.length - 1];
    const candidateLength = [...current, word].map((item) => item.text).join(' ').length;
    if (current.length && ((word.start - previous.end) > 0.62 || current.length >= maxWords || candidateLength > maxCharacters)) flush();
    current.push(word);
    const token = word.text.toLowerCase().replace(/[^a-z0-9']/g, '');
    if (/[.!?;:]$/.test(word.text) || (/,$/.test(word.text) && current.length >= 2) || (current.length >= targetWords && !smallWords.has(token)) || current.length >= maxWords) flush();
  });
  flush();
  const chunk = chunks.find((items) => timeSec >= items[0].start - 0.1 && timeSec <= items[items.length - 1].end + 0.12);
  if (!chunk) return null;
  let activeIndex = 0;
  chunk.forEach((word, index) => { if (timeSec >= word.start - 0.06) activeIndex = index; });
  return { words: chunk.map((word) => word.text), activeIndex, start: chunk[0].start - 0.1, end: chunk[chunk.length - 1].end + 0.12 };
}

function cameraClamp(value, low, high) {
  return Math.max(low, Math.min(high, Number(value)));
}

function cameraMinimumJerk(value) {
  const t = cameraClamp(value, 0, 1);
  return t * t * t * (10 + t * (-15 + 6 * t));
}

function cameraFlowEase(value) {
  const t = cameraClamp(value, 0, 1);
  return cameraClamp(t + 0.18 * Math.sin(Math.PI * t), 0, 1);
}

function safeCameraPose(pose = {}) {
  return {
    x: cameraClamp(pose.x ?? 0.5, 0, 1),
    y: cameraClamp(pose.y ?? 0.5, 0, 1),
    zoom: cameraClamp(pose.zoom ?? 1, 1, 5),
  };
}

function lerpCameraPose(from, to, progress) {
  return {
    x: from.x + (to.x - from.x) * progress,
    y: from.y + (to.y - from.y) * progress,
    zoom: from.zoom + (to.zoom - from.zoom) * progress,
  };
}

// Browser counterpart of engine/art_engine/camera_renderer.py::build_camera_path.
// Keeping this math identical makes the canvas a true render preview.
function renderedCameraPoseAt(beats, timeSec, duration, fps = 60) {
  const frameCount = Math.max(2, Math.round(Math.max(0.1, duration) * fps));
  const frame = Math.max(0, Math.min(frameCount - 1, Math.floor(Math.max(0, timeSec) * fps)));
  let previous = { x: 0.5, y: 0.5, zoom: 1 };
  let activeIndex = 0;

  for (let index = 0; index < beats.length; index++) {
    const beat = beats[index];
    const start = Math.max(0, Math.min(frameCount - 1, Math.round(Number(beat.start_seconds || 0) * fps)));
    const end = Math.max(start + 1, Math.min(frameCount, Math.round(Number(beat.end_seconds || duration) * fps)));
    let target = safeCameraPose(beat);
    let startPose = { ...previous };
    const microZoom = cameraClamp(beat.micro_zoom ?? 0.0045, 0.0015, 0.009);
    const direction = index % 2 ? -1 : 1;
    let curveControl = null;
    const mode = String(beat.edit_instruction || 'smooth_focus').toLowerCase();

    if (mode.includes('hook_reveal')) {
      const fallbackHookZoom = Math.min(5, Math.max(1.35, target.zoom * 1.16));
      startPose = safeCameraPose({
        x: beat.hook_x ?? target.x,
        y: beat.hook_y ?? target.y,
        zoom: beat.hook_zoom ?? fallbackHookZoom,
      });
    } else if (mode.includes('cut')) {
      const originalTarget = { ...target };
      startPose = safeCameraPose({ ...originalTarget, zoom: Math.max(1, originalTarget.zoom * (1 - microZoom * 0.8)) });
      target = originalTarget;
    } else if (mode.includes('action_track') || mode.includes('guided_pan')) {
      curveControl = safeCameraPose({
        x: beat.path_from_x ?? startPose.x,
        y: beat.path_from_y ?? startPose.y,
        zoom: Math.max(1, target.zoom * 0.97),
      });
    }

    const beatFrames = Math.max(1, end - start);
    const endPose = safeCameraPose({
      x: target.x + direction * Math.min(0.0024, 0.0012 / Math.max(1, target.zoom)),
      y: target.y - direction * Math.min(0.0018, 0.0009 / Math.max(1, target.zoom)),
      zoom: target.zoom * (1 + microZoom),
    });

    if (frame >= start && frame < end) {
      activeIndex = index;
      const local = frame - start;
      const progress = cameraFlowEase(local / Math.max(1, beatFrames - 1));
      if (curveControl) {
        const inverse = 1 - progress;
        return {
          x: inverse * inverse * startPose.x + 2 * inverse * progress * curveControl.x + progress * progress * endPose.x,
          y: inverse * inverse * startPose.y + 2 * inverse * progress * curveControl.y + progress * progress * endPose.y,
          zoom: inverse * inverse * startPose.zoom + 2 * inverse * progress * curveControl.zoom + progress * progress * endPose.zoom,
          activeIndex,
        };
      }
      return { ...lerpCameraPose(startPose, endPose, progress), activeIndex };
    }
    if (frame < start) return { ...previous, activeIndex: Math.max(0, index - 1) };
    previous = endPose;
    activeIndex = index;
  }
  return { ...previous, activeIndex };
}

function drawCanvasPreviewFrame(timeSec = 0) {
  const canvas = $('#camera-canvas');
  if (!canvas || !state.project?.files?.image) return;

  const ctx = canvas.getContext('2d');
  const imageUrl = fileUrl(state.project.files.image);
  if (!state.previewImage || state.previewImageUrl !== imageUrl) {
    const loadingImage = new Image();
    state.previewImage = loadingImage;
    state.previewImageUrl = imageUrl;
    loadingImage.onload = () => {
      if (state.previewImage === loadingImage) drawCanvasPreviewFrame(state.previewTime);
    };
    loadingImage.src = imageUrl;
    return;
  }
  const img = state.previewImage;
  if (!img.complete || !img.naturalWidth) return;

    const isVertical = state.project.format === 'vertical';
    canvas.width = isVertical ? 720 : 1280;
    canvas.height = isVertical ? 1280 : 720;

    const totalDuration = getCameraTimelineDuration();

    const rows = [...document.querySelectorAll('.beat-row')];
    let beats = rows.map((row) => readBeatRow(row, totalDuration));

    if (beats.length === 0) {
      beats = [{ start_seconds: 0, end_seconds: totalDuration, focus_label: 'Overall Painting', x: 0.5, y: 0.5, zoom: 1.8, edit_instruction: 'zoom_in' }];
    }

    const cameraPose = renderedCameraPoseAt(beats, timeSec || 0, totalDuration, 60);
    const i = cameraPose.activeIndex;
    const z = cameraPose.zoom;
    const cx = cameraPose.x;
    const cy = cameraPose.y;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Calculate base source crop dimensions for 100% COVER fit (entire canvas filled by artwork image)
    const imgAspect = img.naturalWidth / img.naturalHeight;
    const canvasAspect = canvas.width / canvas.height;

    let baseSrcW = img.naturalWidth;
    let baseSrcH = img.naturalHeight;

    if (imgAspect > canvasAspect) {
      // Image is wider than canvas -> crop left/right to match canvas aspect ratio
      baseSrcW = img.naturalHeight * canvasAspect;
      baseSrcH = img.naturalHeight;
    } else {
      // Image is taller than canvas -> crop top/bottom to match canvas aspect ratio
      baseSrcH = img.naturalWidth / canvasAspect;
      baseSrcW = img.naturalWidth;
    }

    // Apply camera zoom (z >= 1.0)
    const safeZ = Math.max(1, z);
    const srcW = baseSrcW / safeZ;
    const srcH = baseSrcH / safeZ;

    // Center on focal position (cx, cy) and clamp strictly inside image boundaries
    const srcX = Math.max(0, Math.min(img.naturalWidth - srcW, cx * img.naturalWidth - srcW / 2));
    const srcY = Math.max(0, Math.min(img.naturalHeight - srcH, cy * img.naturalHeight - srcH / 2));

    ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, canvas.width, canvas.height);

    // Draw active beat badge
    const activeBeat = beats[i] || beats[0] || { focus_label: 'Overall Painting' };
    ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
    ctx.fillRect(20, 20, 260, 42);
    ctx.fillStyle = '#4ade80';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText(`BEAT ${i + 1}/${beats.length}: ${String(activeBeat.focus_label || 'Focus').toUpperCase()}`, 32, 46);

    // Draw active subtitle overlay if available
    const srtContent = state.project?.captions_srt_content;
    if (srtContent && $('#burn-captions')?.checked) {
      const previewCaption = previewCaptionAt(timeSec, isVertical);
      const cues = previewCaption ? [] : parseSrt(srtContent);
      const fallbackCue = cues.find((c) => timeSec >= c.startSec && timeSec <= c.endSec);
      const activeCue = previewCaption ? { text: previewCaption.words.join(' ') } : fallbackCue;
      if (activeCue && activeCue.text) {
        ctx.save();
        let capPos = $('#caption-position')?.value || 'adaptive';
        if (capPos === 'adaptive') {
          const intervalStart = previewCaption?.start ?? timeSec;
          const intervalEnd = previewCaption?.end ?? timeSec;
          const overlapsLowerDetail = beats.some((beat) => {
            const overlap = Math.max(0, Math.min(intervalEnd, Number(beat.end_seconds)) - Math.max(intervalStart, Number(beat.start_seconds)));
            const focusY = Number(beat?.y ?? beat?.anchor_y ?? 0.5);
            return overlap >= 0.12 && Number.isFinite(focusY) && focusY >= 0.62;
          });
          capPos = overlapsLowerDetail ? 'top' : 'bottom';
        }
        const capSize = $('#caption-size')?.value || 'medium';
        const capStyle = $('#caption-style')?.value || 'cinematic';

        let fontSize = isVertical ? 30 : 27;
        if (capSize === 'small') fontSize = isVertical ? 24 : 21;
        else if (capSize === 'large') fontSize = isVertical ? 38 : 34;
        else if (capSize === 'xlarge') fontSize = isVertical ? 46 : 41;

        ctx.font = `700 ${fontSize}px sans-serif`;

        const words = activeCue.text.trim().split(/\s+/);
        const maxLineWidth = canvas.width - 160;
        const lines = [];
        let currentLine = words.length ? [words[0]] : [];

        for (let w = 1; w < words.length; w++) {
          const testLine = [...currentLine, words[w]].join(' ');
          if (ctx.measureText(testLine).width <= maxLineWidth) {
            currentLine.push(words[w]);
          } else {
            lines.push(currentLine);
            currentLine = [words[w]];
          }
        }
        if (currentLine.length) lines.push(currentLine);

        const lineHeight = fontSize * 1.3;
        const totalTextHeight = lines.length * lineHeight;
        const bgPaddingH = 24;
        const bgPaddingV = 14;

        let maxMeasuredW = 0;
        lines.forEach((lineWords) => {
          const w = ctx.measureText(lineWords.join(' ')).width;
          if (w > maxMeasuredW) maxMeasuredW = w;
        });

        const bgWidth = Math.min(canvas.width - 40, maxMeasuredW + bgPaddingH * 2);
        const bgHeight = totalTextHeight + bgPaddingV * 2;
        const bgX = (canvas.width - bgWidth) / 2;

        let bgY = 0;
        if (capPos === 'top') {
          const topMargin = isVertical ? 210 : 80;
          bgY = topMargin;
        } else if (capPos === 'middle') {
          bgY = (canvas.height - bgHeight) / 2;
        } else {
          const bottomMargin = isVertical ? 260 : 80;
          bgY = canvas.height - bottomMargin - bgHeight;
        }

        if (capStyle === 'boxed') {
          ctx.fillStyle = 'rgba(0, 0, 0, 0.58)';
          ctx.beginPath();
          if (ctx.roundRect) {
            ctx.roundRect(bgX, bgY, bgWidth, bgHeight, 12);
          } else {
            ctx.rect(bgX, bgY, bgWidth, bgHeight);
          }
          ctx.fill();
        }
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.92)';
        ctx.lineWidth = capStyle === 'minimal' ? 2 : 5;
        ctx.lineJoin = 'round';
        let globalWordIndex = 0;
        lines.forEach((lineWords, index) => {
          const lineY = bgY + bgPaddingV + (index + 0.5) * lineHeight;
          const lineText = lineWords.join(' ');
          let wordX = (canvas.width - ctx.measureText(lineText).width) / 2;
          lineWords.forEach((word) => {
            const suffix = globalWordIndex < words.length - 1 ? ' ' : '';
            if (capStyle !== 'boxed') ctx.strokeText(word, wordX, lineY);
            ctx.fillStyle = previewCaption && globalWordIndex === previewCaption.activeIndex ? '#ffd75b' : '#ffffff';
            ctx.fillText(word, wordX, lineY);
            wordX += ctx.measureText(word + suffix).width;
            globalWordIndex += 1;
          });
        });
        ctx.restore();
      }
    }

    // Draw time readout
    const timeSlider = $('#player-progress');
    const timeDisplay = $('#player-time');
    if (timeSlider) timeSlider.value = (timeSec / totalDuration) * 100;
    if (timeDisplay) timeDisplay.textContent = `${timeSec.toFixed(1)}s / ${totalDuration}s`;
}

function startCameraPreview() {
  const audioPreview = $('#audio-preview');
  state.previewPlaying = true;
  $('#play-camera-preview').textContent = '⏸ Pause Camera Preview';

  if (audioPreview && audioPreview.src && !audioPreview.hidden) {
    try {
      audioPreview.currentTime = state.previewTime;
      const promise = audioPreview.play();
      if (promise && typeof promise.catch === 'function') {
        promise.catch(() => { /* ignore play/pause/abort race errors */ });
      }
    } catch (_) {}
  }

  let lastTime = performance.now();
  function loop(now) {
    if (!state.previewPlaying) return;
    const delta = (now - lastTime) / 1000;
    lastTime = now;

    if (audioPreview && !audioPreview.paused) {
      state.previewTime = audioPreview.currentTime;
    } else {
      state.previewTime += delta;
      const maxDur = getCameraTimelineDuration();
      if (state.previewTime >= maxDur) {
        state.previewTime = 0;
      }
    }

    drawCanvasPreviewFrame(state.previewTime);
    state.animFrameId = requestAnimationFrame(loop);
  }

  state.animFrameId = requestAnimationFrame(loop);
}

function stopCameraPreview() {
  state.previewPlaying = false;
  if (state.animFrameId) cancelAnimationFrame(state.animFrameId);
  const playBtn = $('#play-camera-preview');
  if (playBtn) playBtn.textContent = '🎬 Play Camera Movement Preview';

  const audioPreview = $('#audio-preview');
  if (audioPreview && !audioPreview.paused) {
    try { audioPreview.pause(); } catch (_) {}
  }
}

function renderPackage(project) {
  const target = $('#package-results'); const pkg = project.package;
  if (!pkg) { target.hidden = true; return; }
  target.hidden = false;

  const artworkUrl = fileUrl(project.files?.image);

  target.innerHTML = `
    <div class="package-grid">
      <article class="result-card">
        <h3>Timing recommendation</h3>
        <p><strong>${escapeHtml(pkg.recommended_seconds)} seconds.</strong> ${escapeHtml(pkg.duration_rationale || '')}</p>
        <p>${escapeHtml(pkg.word_count)} words generated. Actual final duration follows your voice-over.</p>
        <h3>Claims used</h3>
        <ul>${(pkg.claims_used || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
        <h3>Claims to verify</h3>
        <ul>${(pkg.claims_to_verify || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('') || '<li>None listed.</li>'}</ul>
      </article>

      <article class="result-card">
        <h3>Music direction</h3>
        <p><strong>${escapeHtml(pkg.music?.mood || '')}</strong> · ${escapeHtml(pkg.music?.tempo || '')}</p>
        <p>${escapeHtml(pkg.music?.instrumentation || '')}</p>
        <p>${escapeHtml(pkg.music?.mix_note || '')}</p>
        <div class="music-links">${(pkg.music?.libraries || []).map((item) => `<a href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(item.name)} ↗</a>`).join('')}</div>
        <p class="hint">Check the track license yourself, save attribution/receipt if needed, then upload only a permitted file.</p>
      </article>
    </div>

    <article class="result-card" style="margin-top:16px;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <h3 style="margin:0;">Review and approve the script</h3>
        <span id="target-duration-badge" style="background:#e0f2fe; color:#0369a1; padding:4px 10px; border-radius:12px; font-weight:600; font-size:0.85rem;">⏱️ Target Video: ${escapeHtml(project.requested_seconds || 60)}s</span>
      </div>
      <textarea id="script-editor" class="script-editor" style="margin-top:10px;">${escapeHtml(pkg.script || '')}</textarea>

      <div id="script-pacing-bar" style="margin-top:8px; padding:10px 14px; background:rgba(0,0,0,0.03); border-radius:8px; border:1px solid rgba(0,0,0,0.08); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; font-size:0.88rem;">
        <div>
          <strong>Script length:</strong> <span id="script-word-count" style="font-weight:700;">0</span> words
          (<span id="script-estimated-sec" style="font-weight:700;">0.0</span>s estimated spoken reading time)
        </div>
        <div id="script-pacing-status" style="font-weight:600;"></div>
      </div>

      <div class="metadata-grid" style="margin-top:14px;">
        <label>Video title<input id="meta-title" value="${escapeHtml(pkg.metadata?.title || '')}" /></label>
        <label>Hashtags (comma-separated)<input id="meta-hashtags" value="${escapeHtml((pkg.metadata?.hashtags || []).map((tag) => `#${tag}`).join(', '))}" /></label>
        <label class="wide">Video description<textarea id="meta-description" rows="4">${escapeHtml(pkg.metadata?.description || '')}</textarea></label>
      </div>

      <div class="focal-studio">
        <div class="focal-studio-header">
          <h4>🎨 Interactive Camera Zoom &amp; Pan Studio</h4>
          <span class="hint">Click anywhere on the painting to set focus points (X, Y) for each camera beat!</span>
        </div>

        <div class="focal-studio-grid">
          <div>
            <div id="interactive-map-wrapper" class="interactive-map-wrapper">
              ${artworkUrl ? `<img src="${artworkUrl}" alt="Artwork focus map" />` : '<p style="padding:40px;color:#94a3b8;text-align:center;">Upload artwork image to enable camera studio</p>'}
              <div id="focal-pins-container"></div>
              <div id="focal-zoom-box" class="focal-box" style="display:none;"></div>
            </div>
            <p class="hint" style="margin-top:8px;">Numbered pins show the sequence of camera focal points. Click on the painting to re-target the active beat.</p>
          </div>

          <div class="canvas-player-container">
            <canvas id="camera-canvas"></canvas>
            <input type="range" id="player-progress" class="player-progress" value="0" min="0" max="100" step="0.1" />
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span id="player-time" class="player-time">0.0s / 60.0s</span>
              <button type="button" id="play-camera-preview" class="primary">🎬 Play Camera Movement Preview</button>
            </div>
          </div>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:18px;">
        <h3 style="margin:0;">Camera sequence plan</h3>
        <button type="button" id="sync-timing-btn" class="secondary-btn">⏱️ Auto-sync camera beats with voice duration</button>
      </div>
      <p class="hint">Adjust start and end timestamps (in seconds) for each zoom beat to align perfectly with your narration.</p>
      <div id="beat-insert-panel" class="beat-insert-panel" hidden>
        <div>
          <strong>Insert a local camera beat</strong>
          <p>Choose its exact interval. Only shots touching that interval will be split or trimmed; the rest of your edit will not move.</p>
        </div>
        <label>Start (s)<input id="insert-beat-start" type="number" min="0" max="600" step="0.1" /></label>
        <label>End (s)<input id="insert-beat-end" type="number" min="0" max="600" step="0.1" /></label>
        <button type="button" id="confirm-insert-beat" class="primary">Insert here</button>
        <button type="button" id="cancel-insert-beat" class="secondary-btn">Cancel</button>
      </div>
      <div id="beat-list"></div>
      <div style="display:flex;gap:10px;margin-top:12px;">
        <button type="button" id="add-beat">+ Add camera beat</button>
        <button type="button" class="primary save-package" id="save-package">Save script &amp; exact camera edits</button>
      </div>
    </article>
  `;

  const beatList = $('#beat-list');
  const audioEl = $('#audio-preview');
  const actualAudioDur = (audioEl && audioEl.duration && !isNaN(audioEl.duration) && audioEl.duration > 0)
    ? audioEl.duration
    : (project.audio_duration || pkg.recommended_seconds || project.requested_seconds || 30);

  let rawBeats = pkg.visual_beats || [];
  if (rawBeats.length > 0 && actualAudioDur) {
    const lastBeat = rawBeats[rawBeats.length - 1];
    // If the last beat end timestamp exceeds actual audio duration (e.g. 30s when voice is 26s)
    if (parseFloat(lastBeat.end_seconds) > actualAudioDur) {
      lastBeat.end_seconds = Math.round(actualAudioDur * 10) / 10;
    }
  }

  const totalBeats = rawBeats.length || 1;
  rawBeats.forEach((beat, idx) => beatList.append(beatRow(beat, idx, totalBeats, actualAudioDur)));

  initInteractiveMap();
  updateFocalMapPins();
  drawCanvasPreviewFrame(0);

  const syncBtn = $('#sync-timing-btn');
  if (syncBtn) {
    syncBtn.addEventListener('click', async () => {
      try {
        const updated = await withBusy(syncBtn, 'Mapping spoken details...', () => api(`/api/projects/${state.project.id}/captions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ speech_model: $('#speech-model')?.value || 'small', device: 'auto' })
        }));
        setProject(updated);
        notify('Every narration segment is now mapped to its matching visible region.', 'success');
      } catch (_) {}
    });
  }

  $('#add-beat').addEventListener('click', () => {
    const rows = [...document.querySelectorAll('.beat-row')];
    const duration = getCameraTimelineDuration();
    const activeRow = rows[state.activeBeatIndex] || rows.find((row) => {
      const beat = readBeatRow(row, duration);
      return state.previewTime >= beat.start_seconds && state.previewTime < beat.end_seconds;
    });
    const activeBeat = activeRow ? readBeatRow(activeRow, duration) : { start_seconds: 0, end_seconds: duration };
    const hostStart = Number(activeBeat.start_seconds || 0);
    const hostEnd = Number(activeBeat.end_seconds || duration);
    const center = state.previewTime >= hostStart && state.previewTime <= hostEnd
      ? state.previewTime
      : (hostStart + hostEnd) / 2;
    const suggestedLength = Math.min(2.5, Math.max(0.8, (hostEnd - hostStart) * 0.4));
    let suggestedStart = Math.max(hostStart, center - suggestedLength / 2);
    let suggestedEnd = Math.min(hostEnd, suggestedStart + suggestedLength);
    suggestedStart = Math.max(hostStart, suggestedEnd - suggestedLength);

    const panel = $('#beat-insert-panel');
    $('#insert-beat-start').value = (Math.round(suggestedStart * 10) / 10).toFixed(1);
    $('#insert-beat-end').value = (Math.round(suggestedEnd * 10) / 10).toFixed(1);
    panel.hidden = false;
    $('#insert-beat-start').focus();
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  $('#confirm-insert-beat').addEventListener('click', () => {
    if (insertCameraBeat($('#insert-beat-start').value, $('#insert-beat-end').value)) {
      $('#beat-insert-panel').hidden = true;
    }
  });
  $('#cancel-insert-beat').addEventListener('click', () => {
    $('#beat-insert-panel').hidden = true;
  });
  ['#insert-beat-start', '#insert-beat-end'].forEach((selector) => {
    $(selector).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') $('#confirm-insert-beat').click();
      if (event.key === 'Escape') $('#cancel-insert-beat').click();
    });
  });

  $('#save-package').addEventListener('click', savePackage);

  $('#play-camera-preview').addEventListener('click', () => {
    if (state.previewPlaying) stopCameraPreview();
    else startCameraPreview();
  });

  $('#player-progress').addEventListener('input', (e) => {
    const audioEl = $('#audio-preview');
    const actualAudioDur = (audioEl && audioEl.duration && !isNaN(audioEl.duration) && audioEl.duration > 0)
      ? audioEl.duration
      : (state.project?.audio_duration || state.project?.requested_seconds || 30);
    state.previewTime = (parseFloat(e.target.value) / 100) * actualAudioDur;
    drawCanvasPreviewFrame(state.previewTime);
  });

  const scriptEditor = $('#script-editor');
  if (scriptEditor) {
    const updatePacing = () => {
      const text = scriptEditor.value.trim();
      const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
      const estSecNum = (words / 2.2);
      const estSec = estSecNum.toFixed(1);

      const audioEl = $('#audio-preview');
      const isAudioUploaded = Boolean(audioEl && audioEl.src && !audioEl.hidden && audioEl.duration && !isNaN(audioEl.duration));
      const targetDuration = isAudioUploaded ? audioEl.duration : (state.project?.requested_seconds || 60);

      const wordCountEl = $('#script-word-count');
      const estSecEl = $('#script-estimated-sec');
      const statusEl = $('#script-pacing-status');

      if (wordCountEl) wordCountEl.textContent = words;
      if (estSecEl) estSecEl.textContent = estSec;

      if (statusEl) {
        const diff = Math.abs(estSecNum - targetDuration);
        const label = isAudioUploaded ? '🎙️ Voice Audio Duration' : '⏱️ Target Video Duration';

        if (diff <= 3) {
          statusEl.innerHTML = `<span style="color:#16a34a;">✓ ${label}: ${targetDuration.toFixed(1)}s (Script est: ${estSec}s) — Perfect timing sync!</span>`;
        } else if (estSecNum > targetDuration) {
          statusEl.innerHTML = `<span style="color:#d97706;">⚠️ Script is longer than ${label} (${estSec}s vs ${targetDuration.toFixed(1)}s). Consider trimming ~${Math.round((estSecNum - targetDuration) * 2.2)} words.</span>`;
        } else {
          statusEl.innerHTML = `<span style="color:#0284c7;">ℹ️ Script is concise (${estSec}s vs ${targetDuration.toFixed(1)}s target). Add ~${Math.round((targetDuration - estSecNum) * 2.2)} words for full length.</span>`;
        }
      }
    };

    scriptEditor.addEventListener('input', updatePacing);
    updatePacing();
  }
}

async function savePackage(showNotification = true) {
  if (!state.project?.id || !document.querySelector('.beat-row')) return false;
  const audioEl = $('#audio-preview');
  const actualAudioDur = (audioEl && audioEl.duration && !isNaN(audioEl.duration) && audioEl.duration > 0)
    ? audioEl.duration
    : (state.project?.audio_duration || state.project?.requested_seconds || 30);

  const rows = [...document.querySelectorAll('.beat-row')];
  const visual_beats = rows.map((row, idx) => readBeatRow(row, idx === rows.length - 1 ? actualAudioDur : 0));

  const payload = {
    script: $('#script-editor')?.value || state.project.package?.script || '',
    visual_beats,
    title: $('#meta-title')?.value || state.project.package?.metadata?.title || '',
    description: $('#meta-description')?.value || state.project.package?.metadata?.description || '',
    hashtags: ($('#meta-hashtags')?.value || '').split(',').map((tag) => tag.trim()).filter(Boolean)
  };

  const button = $('#save-package');
  try {
    let updatedProject;
    if (showNotification && button) {
      updatedProject = await withBusy(button, 'Saving approval…', () => api(`/api/projects/${state.project.id}/package`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }));
      setProject(updatedProject);
      notify('Saved exactly as your manual camera plan. Automatic replanning is now disabled for this edit.', 'success');
    } else {
      updatedProject = await api(`/api/projects/${state.project.id}/package`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      setProject(updatedProject);
    }
    return true;
  } catch (_) {
    return false;
  }
}

function renderOutput(project) {
  const target = $('#render-results');
  if (!project.captions && !project.render) { target.hidden = true; return; }
  target.hidden = false;

  let captionsHtml = '';
  if (project.captions) {
    captionsHtml = `
      <div class="result-card" style="margin-bottom:16px;">
        <h3>💬 Voice-aligned adaptive captions</h3>
        <p>
          <a class="primary-link" href="${project.files.captions}" download>Download captions.srt</a> · 
          ${escapeHtml(project.captions?.word_count || '')} words · language ${escapeHtml(project.captions?.detected_language || 'en')}
        </p>
        <p class="hint">Short phrases are kept inside social-video safe zones and automatically move away from the detail followed by the camera.</p>
        <label style="display:block;margin-top:12px;">
          <strong>Review / Edit Subtitles (.srt):</strong>
          <textarea id="srt-editor" class="script-editor" style="min-height:160px;font-family:monospace;font-size:0.88rem;margin-top:6px;">${escapeHtml(project.captions_srt_content || '')}</textarea>
        </label>
        <button type="button" id="save-srt-button" class="primary" style="margin-top:10px;">Save Updated Subtitles (.srt)</button>
      </div>
    `;
  }

  let editingHtml = '';
  if (project.editing_report) {
    const report = project.editing_report;
    const sourceLabels = {
      'user-authored': 'Manual edit — protected',
      'original-creative-montage': 'Original montage preserved',
      'gemini-multimodal': 'Gemini multimodal director',
      'local-fallback': 'Local semantic director',
    };
    const sourceLabel = sourceLabels[report.director_source] || report.director_source || 'Semantic director';
    editingHtml = `
      <div class="result-card" style="margin-bottom:16px;">
        <h3>Semantic edit director</h3>
        <p><strong>${escapeHtml(sourceLabel)}</strong></p>
        <p><strong>${Number(report.shots || 0)} shots</strong> · ${Number(report.cuts || 0)} intentional cuts · ${Number(report.distinct_regions || 0)} visual regions · quality ${Number(report.quality_score || 0)}/100</p>
        <p class="hint">Median shot ${Number(report.median_shot_seconds || 0).toFixed(1)}s · range ${Number(report.min_shot_seconds || 0).toFixed(1)}–${Number(report.max_shot_seconds || 0).toFixed(1)}s · ${report.quality_passed ? 'editorial QA passed' : 'review recommended'}.</p>
      </div>
    `;
  }

  let videoHtml = '';
  if (project.files.video) {
    const qa = project.render?.camera_quality;
    const qaHtml = qa ? `<p class="hint">Camera QA: ${qa.quality_passed ? '✓ passed' : 'review needed'} · ${escapeHtml(qa.engine || '')} · ${Number(qa.fps || 0)} fps · ${Number(qa.border_exposure_frames || 0)} exposed-border frames · ${Math.round(Number(qa.stable_frame_ratio || 0) * 100)}% stable frames</p>` : '';
    videoHtml = `
      <div class="result-card">
        <h3>🎬 Final Rendered MP4</h3>
        <p><a class="primary-link" href="${project.files.video}" download>Download final.mp4</a></p>
        <video class="video-preview" controls src="${fileUrl(project.files.video)}"></video>
        <p class="hint">${escapeHtml(project.render?.note || '')}</p>
        ${qaHtml}
      </div>
    `;
  }

  target.innerHTML = `${editingHtml}${captionsHtml}${videoHtml}`;

  const saveSrtBtn = $('#save-srt-button');
  if (saveSrtBtn) {
    saveSrtBtn.addEventListener('click', async () => {
      const srtContent = $('#srt-editor')?.value || '';
      try {
        setProject(await withBusy(saveSrtBtn, 'Saving subtitles…', () => api(`/api/projects/${state.project.id}/captions`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ srt_content: srtContent })
        })));
        notify('Subtitles saved successfully! You can re-render the final MP4 with updated captions.', 'success');
      } catch (_) {}
    });
  }
}

async function upload(slot, input) {
  if (!input.files[0]) return;
  const file = input.files[0];
  const form = new FormData();
  form.append('file', file);
  try {
    const updatedProject = await api(`/api/projects/${state.project.id}/${slot}`, { method: 'POST', body: form });
    setProject(updatedProject);
    notify(`New ${slot} uploaded successfully (${file.name}).`, 'success');
  } catch (error) {
    notify(error.message, 'error');
  } finally {
    input.value = '';
  }
}

$('#project-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const form = new FormData(event.currentTarget);
  const payload = Object.fromEntries(form.entries()); payload.requested_seconds = Number(payload.requested_seconds); payload.image_rights_confirmed = form.get('image_rights_confirmed') === 'on';
  const button = $('button[type="submit"]', event.currentTarget);

  // If there's an active project and the user is updating settings
  if (state.project?.id) {
    try {
      setProject(await withBusy(button, 'Updating…', () => api(`/api/projects/${state.project.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })));
      notify('Project settings updated.', 'success');
      $('#workspace').scrollIntoView({ behavior: 'smooth' });
      return;
    } catch (_) {}
  }

  try { setProject(await withBusy(button, 'Creating…', () => api('/api/projects', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}))); notify('Project created. Upload the artwork image to continue.', 'success'); $('#workspace').scrollIntoView({behavior:'smooth'}); } catch (_) {}
});

$('#image-input').addEventListener('change', (event) => upload('image', event.currentTarget));
$('#audio-input').addEventListener('change', (event) => upload('audio', event.currentTarget));
$('#music-input').addEventListener('change', (event) => upload('music', event.currentTarget));
$('#music-library-select')?.addEventListener('change', (event) => {
  const track = state.musicLibrary.find((item) => item.relative_path === event.currentTarget.value);
  const preview = $('#music-library-preview');
  $('#use-library-track').disabled = !track || !state.project?.id;
  preview.hidden = !track;
  setMediaSrc(preview, track?.preview_url || '');
});
$('#use-library-track')?.addEventListener('click', async () => {
  const button = $('#use-library-track');
  const relativePath = $('#music-library-select')?.value;
  if (!relativePath || !state.project?.id) return;
  try {
    setProject(await withBusy(button, 'Adding track...', () => api(`/api/projects/${state.project.id}/music-library`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ relative_path: relativePath })
    })));
    notify('Music selected from the local library.', 'success');
  } catch (_) {}
});
$('#burn-captions').addEventListener('change', () => {
  hydrateControls();
  drawCanvasPreviewFrame(state.previewTime);
});
$('#caption-position')?.addEventListener('change', () => {
  drawCanvasPreviewFrame(state.previewTime);
});
$('#caption-size')?.addEventListener('change', () => {
  drawCanvasPreviewFrame(state.previewTime);
});
$('#caption-style')?.addEventListener('change', () => drawCanvasPreviewFrame(state.previewTime));

$('#research-button').addEventListener('click', async () => { const button = $('#research-button'); try { setProject(await withBusy(button, 'Researching & analyzing…', () => api(`/api/projects/${state.project.id}/research?vision_model=${encodeURIComponent($('#vision-model').value)}`, {method:'POST'}))); notify('Research and image analysis are ready. Verify the sources, then generate the English package.', 'success'); } catch (_) {} });
$('#package-button').addEventListener('click', async () => { const button = $('#package-button'); try { setProject(await withBusy(button, 'Writing package…', () => api(`/api/projects/${state.project.id}/package`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text_model:$('#text-model').value})}))); notify('Draft generated. Review every statement and approve the final script.', 'success'); } catch (_) {} });
$('#captions-button').addEventListener('click', async () => { const button = $('#captions-button'); try { const syncMode = $('#edit-sync-mode')?.value || 'hybrid'; setProject(await withBusy(button, 'Aligning voice & synchronizing edit…', () => api(`/api/projects/${state.project.id}/captions`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({timing_mode:$('#caption-timing-mode')?.value || 'script-timing-v1',speech_model:$('#speech-model')?.value || 'small',device:'auto',editing_quality:$('#editing-quality')?.value || 'cinematic',edit_sync_mode:syncMode})}))); notify(syncMode === 'regenerate' ? 'Voice alignment and a new semantic montage are ready.' : syncMode === 'keep_original' ? 'Captions aligned; the original montage was preserved.' : 'Captions aligned; the original montage was synchronized to the real voice.', 'success'); } catch (_) {} });
$('#render-button').addEventListener('click', async () => {
  const button = $('#render-button');
  try {
    const renderOptions = {
      burn_captions: $('#burn-captions').checked,
      caption_position: $('#caption-position')?.value || 'adaptive',
      caption_size: $('#caption-size')?.value || 'medium',
      caption_style: $('#caption-style')?.value || 'cinematic',
      editing_quality: $('#editing-quality')?.value || 'cinematic',
      use_music: $('#use-music').checked
    };
    const planSaved = await savePackage(false);
    if (!planSaved) {
      notify('The visible camera plan could not be saved, so rendering was stopped to prevent a preview mismatch.', 'error');
      return;
    }
    setProject(await withBusy(button, 'Rendering video…', () => api(`/api/projects/${state.project.id}/render`, {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({
        ...renderOptions,
        // Captions/regenerate actions may create an edit beforehand, but
        // Render itself must use the exact sequence currently previewed.
        edit_sync_mode: 'keep_original',
        replan_edit: false
      })
    })));
    notify('Final MP4 rendered from the exact camera plan shown in preview.', 'success');
  } catch (_) {}
});

$('#edit-sync-mode')?.addEventListener('change', updateEditSyncControls);

async function checkHealth() {
  try {
    const health = await api('/api/health');
    const status = $('#system-status');
    const hasBrowserKey = Boolean(localStorage.getItem('gemini_api_key'));
    const aiReady = Boolean(health.ai?.configured || hasBrowserKey);
    const ffmpegReady = Boolean(health.ffmpeg?.available);
    const engineReady = Boolean(health.local_engine?.available);
    status.className = aiReady && ffmpegReady && engineReady ? 'status ok' : 'status pending';
    status.textContent = `${aiReady ? 'Gemini ready' : 'Gemini key needed'} • ${engineReady ? 'Local AI ready' : 'Local AI missing'} • ${ffmpegReady ? 'FFmpeg ready' : 'FFmpeg missing'}`;
  } catch (error) {
    $('#system-status').className = 'status error';
    $('#system-status').textContent = 'Server health check failed';
  }
}

async function restoreLastProject() {
  const projectId = localStorage.getItem('art-story-video-project-id');
  if (!projectId) return;
  try {
    setProject(await api(`/api/projects/${projectId}`));
  } catch (_) {
    localStorage.removeItem('art-story-video-project-id');
  }
}

function renderRecentProjects(projects) {
  const section = $('#recent-projects');
  const list = $('#recent-project-list');
  section.hidden = projects.length === 0;
  list.replaceChildren();
  for (const project of projects) {
    const row = document.createElement('article');
    row.className = 'recent-project';
    const details = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = `${project.artist}${project.artwork_title ? ` — ${project.artwork_title}` : ''}`;
    const status = document.createElement('p');
    status.textContent = [project.has_image ? 'image' : null, project.has_package ? 'script' : null, project.has_audio ? 'voice' : null, project.has_video ? 'video' : null].filter(Boolean).join(' · ') || 'project details only';
    details.append(name, status);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '8px';

    const resume = document.createElement('button');
    resume.type = 'button'; resume.textContent = 'Resume';
    resume.className = 'secondary-btn';
    resume.addEventListener('click', async () => {
      try {
        setProject(await withBusy(resume, 'Opening…', () => api(`/api/projects/${project.id}`)));
        $('#workspace').scrollIntoView({behavior:'smooth'});
      } catch (_) {}
    });

    const del = document.createElement('button');
    del.type = 'button'; del.textContent = '🗑️ Delete';
    del.className = 'danger-btn';
    del.addEventListener('click', async () => {
      const projName = `${project.artist}${project.artwork_title ? ' — ' + project.artwork_title : ''}`;
      if (!confirm(`Are you sure you want to delete project "${projName}"?`)) return;
      try {
        await withBusy(del, 'Deleting…', () => api(`/api/projects/${project.id}`, { method: 'DELETE' }));
        notify(`Project "${projName}" deleted.`, 'success');
        if (state.project?.id === project.id) {
          resetToNewProject();
        } else {
          loadRecentProjects();
        }
      } catch (_) {}
    });

    actions.append(resume, del);
    row.append(details, actions);
    list.append(row);
  }
}

async function loadRecentProjects() {
  try { renderRecentProjects(await api('/api/projects')); }
  catch (_) { /* The new-project flow remains available if storage is temporarily unavailable. */ }
}

function initApiKeyControls() {
  const input = $('#gemini-key-input');
  const btn = $('#save-gemini-key-btn');
  const status = $('#gemini-key-status');
  if (!input || !btn || !status) return;

  const saved = localStorage.getItem('gemini_api_key') || '';
  input.value = saved;
  updateStatus(saved);

  function updateStatus(val) {
    if (val.trim()) {
      status.textContent = '✓ Using Custom API Key';
      status.style.color = '#16a34a';
      status.style.fontWeight = '600';
    } else {
      status.textContent = 'Using System Default';
      status.style.color = '';
      status.style.fontWeight = 'normal';
    }
  }

  btn.addEventListener('click', () => {
    const val = input.value.trim();
    if (val) {
      localStorage.setItem('gemini_api_key', val);
      notify('Custom Gemini API Key saved locally!', 'success');
    } else {
      localStorage.removeItem('gemini_api_key');
      notify('Custom key removed. Reverted to system default.', 'info');
    }
    updateStatus(val);
  });
}

function initDurationControls() {
  const secInput = $('#requested-seconds-input');
  const hint = $('#target-words-hint');

  const updateHint = () => {
    if (!secInput || !hint) return;
    const val = Math.max(5, Math.min(600, parseInt(secInput.value, 10) || 60));
    const targetWords = Math.round(val * 2.2);
    hint.textContent = `🎯 Target narration speed: ~${targetWords} words for ${val}s video (~2.2 words/sec).`;
  };

  if (secInput) {
    secInput.addEventListener('input', updateHint);
    updateHint();
  }

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sec = btn.dataset.sec;
      if (sec && secInput) {
        secInput.value = sec;
        updateHint();
      }
    });
  });

  const updateDurBtn = $('#update-duration-btn');
  if (updateDurBtn) {
    updateDurBtn.addEventListener('click', async () => {
      if (!state.project?.id) return;
      const wsDurInput = $('#workspace-duration-input');
      const newSec = Math.max(5, Math.min(600, parseInt(wsDurInput?.value, 10) || 60));
      try {
        setProject(await withBusy(updateDurBtn, 'Updating…', () => api(`/api/projects/${state.project.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requested_seconds: newSec })
        })));
        notify(`Target duration updated to ${newSec} seconds! Camera beats adjusted.`, 'success');
      } catch (_) {}
    });
  }
}

initApiKeyControls();
initDurationControls();
checkHealth();
loadMusicLibrary();
restoreLastProject();
loadRecentProjects();

