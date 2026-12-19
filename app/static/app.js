let captionLayout;
const captionLayoutReady = import('/static/caption-layout.js').then((module) => { captionLayout = module; });
let anamorphicView = null;
import('/static/anamorphic.js').then((module) => { anamorphicView = module; }).catch(() => {});
let visualLayers, beatSync;
import('/static/beat-sync.js').then((module) => { beatSync = module; });
// Artist reels: the preview cuts between paintings on the frames the export does.
let reelSegmentsModule;
import('/static/reel-segments.js').then((module) => { reelSegmentsModule = module; if (state.project) drawCanvasPreviewFrame(state.previewTime); });
let artistReelPanel;
import('/static/artist-reel.js').then(({ mountArtistReel }) => {
  artistReelPanel = mountArtistReel($('#artist-reel-host'), { api, getProject: () => state.project, runBusy: withBusy, onSaved: setProject });
  artistReelPanel.refresh();
});
import('/static/visual-layers.js').then((module) => { visualLayers = module; if (state.project) drawCanvasPreviewFrame(state.previewTime); });
let visualEffects;
let experimentsPanel;
let presentationPanel;
let shortsReadinessPanel;
let publishPackPanel, voiceLeadTrimPanel, visualLayersPanel, storyToolsPanel;
let workflowsPanel;
let voiceDirectionPanel, pronunciationPanel, voiceRevisionsPanel, voiceDirectionDirty = false;
import('/static/voice-revisions.js').then(({ mountVoiceRevisions }) => {
  voiceRevisionsPanel = mountVoiceRevisions($('#local-voice-card'), { api, getProject: () => state.project, getVoiceState: () => localVoice,
    runAction: action => localVoiceAction('Preparing a new voice version…', action),
    onSubmitted: async operation => { const epoch = localVoice.epoch; assignVoiceOperation(operation); await loadLocalVoiceState(epoch); scheduleVoicePoll(epoch); if (localVoice.operation?.status === 'completed') await prepareCompletedVoice(epoch); } });
  voiceRevisionsPanel.refresh();
});
import('/static/voice-direction.js').then(({ mountVoiceDirection }) => {
  voiceDirectionPanel = mountVoiceDirection($('#local-voice-card'), { api, getProject: () => state.project, getVoiceState: () => localVoice,
    onChange: () => { voiceDirectionDirty = true; updateLocalVoiceControls(); } }); voiceDirectionPanel.refresh();
});
import('/static/pronunciation.js').then(({ mountPronunciation }) => {
  pronunciationPanel = mountPronunciation($('#local-voice-card'), { api, getProject: () => state.project, onSaved: setProject }); pronunciationPanel.refresh();
});
import('/static/workflows.js').then(({ mountWorkflows }) => {
  workflowsPanel = mountWorkflows($('#workspace'), { api, getProject: () => state.project, onAccepted: setProject });
  workflowsPanel.refresh();
});
import('/static/story-tools.js').then(({ mountStoryTools }) => {
  storyToolsPanel = mountStoryTools($('#workspace'), { api, getProject: () => state.project, runBusy: withBusy, onSaved: setProject });
  storyToolsPanel.refresh();
});
import('/static/experiments.js').then(({ mountExperiments }) => {
  experimentsPanel = mountExperiments($('#workspace'), { api, getProject: () => state.project });
  experimentsPanel.refresh();
});
import('/static/presentation.js').then(({ mountPresentation }) => {
  presentationPanel = mountPresentation($('#presentation-settings-host'), { api, getProject: () => state.project, onSaved: setProject });
  presentationPanel.refresh();
});
import('/static/shorts-readiness.js').then(({ mountShortsReadiness }) => {
  shortsReadinessPanel = mountShortsReadiness($('#shorts-readiness-host'), { api, getProject: () => state.project,
    getOptions: () => ({ useMusic: $('#use-music')?.checked !== false, burnCaptions: $('#burn-captions')?.checked !== false }),
    onSeek: (seconds) => { stopCameraPreview(); state.previewTime = seconds; drawCanvasPreviewFrame(seconds); $('#camera-canvas')?.scrollIntoView({ block: 'center', behavior: 'smooth' }); } });
  shortsReadinessPanel.refresh();
});
import('/static/visual-layers-panel.js').then(({ mountVisualLayers }) => {
  visualLayersPanel = mountVisualLayers($('#shorts-readiness-host'), { api, getProject: () => state.project, runBusy: withBusy, onSaved: setProject,
    onSeek: (seconds) => { stopCameraPreview(); state.previewTime = seconds; drawCanvasPreviewFrame(seconds); $('#camera-canvas')?.scrollIntoView({ block: 'center', behavior: 'smooth' }); } });
  visualLayersPanel.refresh();
});
import('/static/voice-lead-trim.js').then(({ mountVoiceLeadTrim }) => {
  voiceLeadTrimPanel = mountVoiceLeadTrim($('#audio-preview').parentElement, { api, getProject: () => state.project, runBusy: withBusy, onSaved: setProject,
    realign: () => { const button = $('#captions-button'); if (button && !button.disabled) button.click(); } });
  voiceLeadTrimPanel.refresh();
});
import('/static/publish-pack.js').then(({ mountPublishPack }) => {
  publishPackPanel = mountPublishPack($('#publish-pack-host'), { api, getProject: () => state.project, runBusy: withBusy });
  publishPackPanel.refresh();
});
const visualEffectsReady = import('/static/visual-effects.js').then((module) => { visualEffects = module; });
const state = { project: null, activeBeatIndex: 0, previewPlaying: false, previewTime: 0, animFrameId: null, musicLibrary: [], previewImage: null, previewImageUrl: '', reelImages: new Map(), effectMasks: new Map(), effectAlphaMasks: new Map(), maskEditMode: null, activeEffectRow: null, selectionBoxMode: false, selectionDrag: null };
const localVoice = { projectId: null, epoch: 0, controller: null, timer: null, plan: null, operation: null, takes: [], selectedTake: null, heard: new Set(), preparing: new Set(), busy: false, message: '', scriptHash: '', pollStarted: 0 };
const $ = (selector, root = document) => root.querySelector(selector);
const renderControlIds = ['caption-position', 'caption-size', 'caption-style', 'burn-captions', 'use-music', 'editing-quality', 'edit-sync-mode', 'render-profile', 'render-fps'];
function readControls(ids) { return Object.fromEntries(ids.map((id) => { const field = document.getElementById(id); return [id, field?.type === 'checkbox' ? field.checked : field?.value]; })); }
function restoreControls(values = {}) { for (const [id, value] of Object.entries(values)) { const field = document.getElementById(id); if (field && value !== undefined) { if (field.type === 'checkbox') field.checked = value; else field.value = value; } } }
const drafts = new window.StudioDrafts((parts) => {
  const result = {};
  if (parts.has('package') && $('#script-editor')) result.package = readPackageEditor();
  if (parts.has('metadata') && $('#meta-title')) result.metadata = readPublishingEditor();
  if (parts.has('captions') && $('#srt-editor')) result.captions = { srt: $('#srt-editor').value };
  if (parts.has('sources') && $('#source-edit-list')) result.sources = [...document.querySelectorAll('.source-edit-row')].map((row) => Object.fromEntries([...row.querySelectorAll('[data-source]')].map((field) => [field.dataset.source, field.value])));
  if (parts.has('settings')) result.settings = Object.fromEntries([...$('#project-form').elements].filter((field) => field.name).map((field) => [field.name, field.type === 'checkbox' ? field.checked : field.value]));
  return result;
}, (draft) => {
  if (draft.package && state.project?.package) {
    for (const [id, value] of Object.entries({ 'script-editor': draft.package.script, 'meta-title': draft.package.title, 'meta-description': draft.package.description, 'meta-hashtags': draft.package.hashtags?.join(', ') })) if ($('#' + id)) $('#' + id).value = value ?? '';
    renderBeatList(draft.package.visual_beats || []);
    const effects = $('#effect-list');
    if (effects) { effects.replaceChildren(); (draft.package.visual_effects || []).forEach((effect) => effects.append(effectRow(effect))); updateEffectListState(); }
    if ($('#claims-reviewed')) $('#claims-reviewed').checked = Boolean(draft.package.sources_reviewed);
    if ($('#ai-visual-effects-mode') && draft.package.visual_effects_mode) {
      $('#ai-visual-effects-mode').value = draft.package.visual_effects_mode;
      $('#regenerate-camera-btn').textContent = draft.package.visual_effects_mode === 'off' ? 'Plan camera only' : 'Plan camera & effects';
    }
  }
  if (draft.metadata && $('#meta-title')) applyPublishingCopy(draft.metadata);
  updatePublishingPreview();
  if (draft.captions && $('#srt-editor')) $('#srt-editor').value = draft.captions.srt;
  if (draft.settings) for (const [name, value] of Object.entries(draft.settings)) { const field = $('#project-form').elements[name]; if (field) { if (field.type === 'checkbox') field.checked = value; else field.value = value; } }
  if (draft.sources && $('#source-edit-list')) {
    while ($('#source-edit-list').children.length < draft.sources.length) $('#add-research-source').click();
    while ($('#source-edit-list').children.length > draft.sources.length) $('#source-edit-list').lastElementChild.remove();
    [...$('#source-edit-list').children].forEach((row, index) => { for (const field of row.querySelectorAll('[data-source]')) field.value = draft.sources[index][field.dataset.source] || ''; });
  }
  updateFocalMapPins();
}, (text) => { if ($('#draft-status')) $('#draft-status').textContent = text; }, (id, draft, history) => api(`/api/projects/${id}/draft`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ draft, history }) }));

async function openProject(id) {
  await drafts.pending;
  const project = await api(`/api/projects/${id}`);
  try {
    const recovery = await api(`/api/projects/${id}/draft`);
    const key = drafts.key(id);
    const local = JSON.parse(localStorage.getItem(key) || '{}');
    if (recovery?.draft && Number(recovery.draft.saved_at || 0) > Number(local.saved_at || 0)) {
      localStorage.setItem(key, JSON.stringify(recovery.draft));
      localStorage.setItem(`${key}:history`, JSON.stringify(recovery.history || []));
    }
  } catch {}
  return project;
}

document.addEventListener('input', (event) => {
  if (event.target.matches('#srt-editor')) drafts.mark('captions');
  else if (event.target.matches('[data-source]')) drafts.mark('sources');
  else if (event.target.closest('#project-form')) drafts.mark('settings');
  else if (event.target.matches('#meta-title, #meta-description, #meta-hashtags')) { drafts.mark('metadata'); updatePublishingPreview(); }
  else if (event.target.matches('#claims-reviewed, #script-editor, .beat-row input, .beat-row select, .effect-row input, .effect-row select')) drafts.mark('package');
});
document.addEventListener('change', (event) => { if (event.target.closest('.beat-row, .effect-row')) drafts.mark('package'); });
document.addEventListener('click', (event) => {
  if (event.target.closest('#undo-draft')) drafts.undo();
  if (event.target.closest('#interactive-map-wrapper, #confirm-insert-beat, .remove-beat, .effect-remove, #add-spotlight-effect, .effect-refine, .effect-timing-tools')) queueMicrotask(() => drafts.mark('package'));
  if (event.isTrusted && event.target.closest('#add-research-source, .remove-source')) queueMicrotask(() => drafts.mark('sources'));
});

function monitorOperation(projectId, description) {
  const panel = $('#operation-panel');
  if (!panel || !projectId) return () => {};
  let active = true;
  panel.hidden = false;
  $('#operation-label').textContent = description;
  const progress = $('#operation-progress'); progress.removeAttribute('value');
  const started = Date.now();
  const poll = async () => {
    try {
      const job = await api(`/api/projects/${projectId}/job`);
      if (!active) return;
      const elapsed = Math.round((Date.now() - started) / 1000);
      $('#operation-label').textContent = `${job?.phase || description} · ${job?.elapsed_seconds ?? elapsed}s`;
      if (job?.progress != null) { progress.value = job.progress; $('#operation-remaining').textContent = job.progress > 2 ? `About ${Math.ceil(elapsed * (100 - job.progress) / job.progress)}s remaining in this stage` : ''; }
      else {
        progress.removeAttribute('value');
        $('#operation-remaining').textContent = /openai/i.test(job?.phase || '')
          ? 'OpenAI is generating the response. Longer plans can take several minutes; you can cancel safely.'
          : 'Duration depends on your computer and model availability.';
      }
    } catch {}
  };
  const timer = setInterval(poll, 1000);
  const cancel = $('#cancel-operation');
  const onCancel = async () => { cancel.disabled = true; try { await api(`/api/projects/${projectId}/cancel`, { method: 'POST' }); $('#operation-label').textContent = 'Cancelling safely…'; } catch (error) { notify(error.message, 'error'); } };
  cancel.disabled = false; cancel.addEventListener('click', onCancel);
  return () => { active = false; clearInterval(timer); cancel.removeEventListener('click', onCancel); panel.hidden = true; };
}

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
  const token = document.querySelector('meta[name="studio-token"]')?.content;
  options.headers = new Headers(options.headers || {});
  if (token) options.headers.set('X-Studio-Token', token);
  const mutation = !['GET', 'HEAD'].includes(options.method || 'GET');
  const projectMatch = /^\/api\/projects\/([a-f0-9]{32})(?:\/|$)/.exec(url);
  const requestProject = projectMatch?.[1];
  if (mutation && requestProject && requestProject === state.project?.id && !url.endsWith('/cancel')) options.headers.set('If-Match', String(state.project.revision || 0));
  if (mutation && requestProject && requestProject === state.project?.id && /\/(research|package|story\/brief|story\/script|workflows|reel\/paintings)$/.test(url.split('?')[0]) && options.method === 'POST' && (drafts.dirty.has('settings') || drafts.dirty.has('sources'))) throw new Error('Save the project settings and research sources before generating new content.');
  const part = url.endsWith('/research-sources') ? 'sources' : url.endsWith('/metadata') ? 'metadata' : url.endsWith('/package') ? 'package' : url.endsWith('/captions') ? 'captions' : /^\/api\/projects\/[a-f0-9]{32}$/.test(url) ? 'settings' : null;
  const version = part ? drafts.versions[part] || 0 : 0;
  const metadataVersion = drafts.versions.metadata || 0;
  const response = await fetch(url, options);
  const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
  if (!response.ok) throw Object.assign(new Error(body?.detail || `Request failed (${response.status})`), { body, status: response.status });
  if (mutation && requestProject && requestProject === state.project?.id) {
    if (body?.revision) state.project.revision = body.revision;
    if (part) drafts.saved(part, version);
    if (part === 'package') drafts.saved('metadata', metadataVersion);
    if (['research', 'image', 'research-sources'].includes(url.split('/').pop()) || /\/reel\/paintings(?:\/p[2-4])?$/.test(url.split('?')[0])) {
      drafts.flush();
      for (const name of ['package', 'metadata', 'captions', ...(url.endsWith('/image') ? ['sources'] : [])]) drafts.saved(name, drafts.versions[name] || 0);
    }
  }
  return body;
}

async function withBusy(button, busyText, action) {
  const original = button.textContent;
  state.busyCount = (state.busyCount || 0) + 1;
  button.disabled = true;
  button.textContent = busyText;
  hydrateControls();
  const stopProgress = monitorOperation(button.id === 'pull-local-model-btn' ? 'model-download' : state.project?.id, busyText);
  try { return await action(); }
  catch (error) { notify(error.message, 'error'); throw error; }
  finally { stopProgress(); state.busyCount--; button.disabled = false; button.textContent = original; hydrateControls(); }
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

function hydrateControls(restore = false) {
  if (!state.busyCount) {
    for (const button of document.querySelectorAll('[data-studio-busy-disabled]')) {
      button.disabled = false;
      delete button.dataset.studioBusyDisabled;
    }
  }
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

  if (restore && p?.caption_settings?.position && $('#caption-position')) {
    $('#caption-position').value = p.caption_settings.position;
  }
  if (restore && p?.caption_settings?.size && $('#caption-size')) {
    $('#caption-size').value = p.caption_settings.size;
  }
  if (restore && p?.caption_settings?.style && $('#caption-style')) {
    $('#caption-style').value = p.caption_settings.style;
  } else if (restore && p?.presentation?.shorts?.enabled && $('#caption-style')) {
    $('#caption-style').value = 'kinetic';
  }
  if (restore && p?.editing_settings?.quality && $('#editing-quality')) {
    $('#editing-quality').value = p.editing_settings.quality;
  }
  if (restore && p?.editing_settings?.sync_mode && $('#edit-sync-mode')) {
    $('#edit-sync-mode').value = p.editing_settings.sync_mode;
  }
  if (!localStorage.getItem('ai_provider') && p?.ai_settings?.provider && $('#ai-provider-select')) {
    $('#ai-provider-select').value = p.ai_settings.provider;
  }
  updateEditSyncControls();
  const busy = Boolean(state.busyCount);
  for (const selector of ['#research-button', '#package-button', '#captions-button', '#render-button', '#save-package', '#save-srt-button', '#workspace-delete-btn', '#update-duration-btn', '#sync-timing-btn', '#use-library-track', '#workspace-new-btn', '#start-fresh-btn', '#project-form button[type="submit"]']) {
    const button = $(selector);
    if (button && busy && !button.disabled) { button.dataset.studioBusyDisabled = 'true'; button.disabled = true; }
  }
  for (const button of document.querySelectorAll('#workspace-new-btn, #start-fresh-btn, .recent-project button')) button.disabled = busy;
  for (const button of document.querySelectorAll('#regenerate-camera-btn, #restore-camera-btn, #plan-ai-effects, #regenerate-metadata, #save-metadata, #title-options button')) {
    if (busy && !button.disabled) { button.dataset.studioBusyDisabled = 'true'; button.disabled = true; }
  }
  for (const input of document.querySelectorAll('#image-input, #audio-input, #music-input')) input.disabled = busy;
  for (const input of document.querySelectorAll('#meta-title, #meta-description, #meta-hashtags')) input.disabled = busy;
  const next = $('#next-action');
  if (next) next.textContent = !p ? 'Create a project to begin.' : !hasImage ? 'Next: upload your artwork.' : !hasAnalysis ? 'Next: research and analyze the image.' : !p.package ? 'Next: generate your script.' : !approved ? 'Next: review and save the script and camera plan.' : !hasAudio ? 'Next: upload the voice-over.' : !p.captions ? 'Next: align the voice and review captions.' : 'Ready: preview or export your approved video.';
  window.StudioLayout?.setProgress(p ? { project: true, research: hasImage && hasAnalysis, script: approved,
    voice: Boolean(hasAudio && p.captions && p.files?.video), current: !hasImage || !hasAnalysis ? 'research' : !approved ? 'script' : 'voice' } : null);
  updateLocalVoiceControls();
  voiceRevisionsPanel?.refresh();
}

const voicePendingStates = new Set(['submitting', 'submission_unknown', 'queued', 'running', 'cancel_requested']);
const voiceTerminalStates = new Set(['completed', 'failed', 'cancelled']);
const voiceUUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function voiceCurrent(epoch) { return epoch === localVoice.epoch && state.project?.id === localVoice.projectId && !localVoice.controller?.signal.aborted; }
function voiceScriptIsApproved() {
  return Boolean(state.project?.package?.status === 'editor_approved' && $('#script-editor')
    && $('#script-editor').value === state.project.package.script);
}
function voicePlanIsCurrent() {
  return Boolean(localVoice.plan?.script_sha256 === localVoice.scriptHash && localVoice.plan?.engine === $('#voice-engine')?.value
    && (localVoice.plan?.planning_mode ?? localVoice.plan?.plan?.mode) === $('#voice-plan-mode')?.value
    && ($('#voice-plan-mode')?.value !== 'narrative' || !voiceDirectionDirty));
}
function voiceHasPending() { return !localVoice.operation?.waiting_stopped && voicePendingStates.has(localVoice.operation?.status); }
const voiceIntentKey = id => `art-story-myvoice-operation:${id}`;
function saveVoiceIntent(operation) {
  localStorage.setItem(voiceIntentKey(localVoice.projectId), JSON.stringify({ operation_id: operation.operation_id, plan_id: operation.plan_id }));
}
function voiceIntent(id) {
  try {
    const intent = JSON.parse(localStorage.getItem(voiceIntentKey(id)) || 'null');
    return intent && voiceUUID.test(intent.operation_id) && voiceUUID.test(intent.plan_id) ? intent : null;
  } catch { return null; }
}
async function voiceScriptHash(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(value => value.toString(16).padStart(2, '0')).join('');
}
function assignVoiceOperation(operation) {
  const previous = localVoice.operation;
  if (previous?.operation_id === operation?.operation_id && previous?.job?.id && previous.job.id === operation?.job?.id) {
    const oldSequence = previous.job.event_sequence, nextSequence = operation.job.event_sequence;
    if (Number.isInteger(oldSequence) && Number.isInteger(nextSequence) && nextSequence < oldSequence) return;
    if (voiceTerminalStates.has(previous.status) && !voiceTerminalStates.has(operation.status)) return;
    if (previous.status === 'cancel_requested' && ['queued', 'running'].includes(operation.status)) return;
    if (Number.isInteger(oldSequence) && nextSequence === oldSequence && voiceTerminalStates.has(previous.status) && operation.status !== previous.status) return;
  }
  if (operation?.operation_id !== localVoice.operation?.operation_id) localVoice.pollStarted = Date.now();
  localVoice.operation = operation;
  if (operation?.job?.id || operation?.waiting_stopped) {
    try { localStorage.removeItem(voiceIntentKey(localVoice.projectId)); } catch { /* The durable server record remains authoritative. */ }
  }
}
function updateLocalVoiceControls() {
  if (!$('#voice-generate-btn')) return;
  const approved = voiceScriptIsApproved(), busy = localVoice.busy || Boolean(state.busyCount), pending = voiceHasPending();
  $('#voice-script-status').textContent = !state.project?.package || state.project.package.status !== 'editor_approved'
    ? 'Save and approve the English script before preparing local voice.'
    : !approved ? 'The script has unsaved changes. Save and approve it before generating or using a take.'
    : 'The saved and approved script will be spoken exactly; interpretation instructions are kept separate.';
  $('#voice-plan-btn').disabled = !approved || busy || pending;
  $('#voice-generate-btn').disabled = !approved || busy || pending;
  $('#voice-engine').disabled = busy || pending;
  $('#voice-plan-mode').disabled = busy || pending;
  $('#voice-refresh-btn').disabled = !localVoice.projectId || busy;
  const retry = Boolean(localVoice.operation && !localVoice.operation.job && !localVoice.operation.waiting_stopped
    && ['submission_unknown', 'submitting', 'failed'].includes(localVoice.operation.status));
  $('#voice-retry-btn').hidden = !retry;
  $('#voice-retry-btn').disabled = !approved || busy || localVoice.operation?.stale;
  $('#voice-stop-waiting-btn').hidden = !pending;
  $('#voice-stop-waiting-btn').disabled = busy;
  const canCancel = Boolean(localVoice.operation?.job?.id && ['queued', 'running', 'cancel_requested'].includes(localVoice.operation.status));
  $('#voice-cancel-btn').hidden = !canCancel;
  $('#voice-cancel-btn').disabled = busy || localVoice.operation?.status === 'cancel_requested';
  $('#voice-cancel-btn').textContent = localVoice.operation?.status === 'cancel_requested' ? 'Waiting for cancellation…' : 'Cancel synthesis';
  const take = localVoice.takes.find(item => item.take_id === localVoice.selectedTake);
  $('#voice-adopt-btn').disabled = !approved || busy || !take || !localVoice.heard.has(take.take_id);
  $('#voice-audition-status').textContent = take && localVoice.heard.has(take.take_id)
    ? 'Audition started. Use this take when you are satisfied with the voice.' : 'Listen before using this take.';
}
function renderLocalVoice() {
  if (!$('#voice-operation-status')) return;
  const operation = localVoice.operation;
  const descriptions = {
    submitting: 'Submitting the saved voice request…',
    submission_unknown: 'MyVoice may have accepted this request. Retry the same operation to check safely.',
    queued: 'Queued in MyVoice. Waiting for speech generation to start.',
    running: 'MyVoice is generating speech. You can continue editing; a changed script will require another take.',
    cancel_requested: 'Cancellation requested. Waiting for MyVoice to confirm that the job has stopped.',
    cancelled: 'MyVoice confirmed that synthesis was cancelled. Your existing project voice has been preserved.',
    completed: 'Voice generation completed. Prepare or select a take, listen, then use it in the project.',
    failed: operation?.error?.detail || operation?.job?.error || 'The voice job failed. Your existing audio remains available.',
  };
  $('#voice-operation-status').textContent = localVoice.message || (operation?.waiting_stopped && !voiceTerminalStates.has(operation.status)
    ? 'Stopped waiting in Studio. An accepted MyVoice job may still be running; synthesis was not cancelled.'
    : operation?.stale ? 'This operation belongs to an earlier script or voice configuration. Its audio will not be adopted automatically.'
    : descriptions[operation?.status] || 'Prepare an interpretation plan or generate the approved script with your saved voice.');
  renderVoiceProgress(operation);
  const detail = $('#voice-plan-details'), passages = $('#voice-plan-passages');
  detail.hidden = !localVoice.plan?.plan;
  passages.replaceChildren();
  for (const passage of localVoice.plan?.plan?.paragraphs || []) {
    const row = document.createElement('li'), title = document.createElement('strong'), text = document.createElement('p'), reason = document.createElement('p');
    title.textContent = `${passage.id} · ${passage.preset} · ${passage.speed}×`;
    text.textContent = passage.display_text || passage.text; reason.textContent = passage.reason || ''; reason.className = 'hint';
    row.append(title, text, reason); passages.append(row);
  }
  const select = $('#voice-take-select');
  select.replaceChildren();
  for (const [index, take] of localVoice.takes.entries()) {
    const option = document.createElement('option'); option.value = take.take_id;
    option.textContent = `${take.voice_name || 'Saved voice'} · ${Number(take.duration_seconds || 0).toFixed(2)}s${take.adopted ? ' · current project voice' : ''} · take ${index + 1}`;
    select.append(option);
  }
  if (!localVoice.takes.some(take => take.take_id === localVoice.selectedTake)) localVoice.selectedTake = localVoice.takes[0]?.take_id || null;
  select.value = localVoice.selectedTake || '';
  const take = localVoice.takes.find(item => item.take_id === localVoice.selectedTake);
  $('#voice-take-review').hidden = !take;
  const preview = $('#voice-take-preview');
  const audioUrl = take && voiceUUID.test(take.take_id) && localVoice.projectId
    ? `/api/projects/${localVoice.projectId}/voice/takes/${take.take_id}/audio` : '';
  if ((preview.dataset.voiceUrl || '') !== audioUrl) {
    preview.pause(); setMediaSrc(preview, audioUrl); preview.dataset.voiceUrl = audioUrl;
  }
  $('#voice-take-info').textContent = take ? `${take.voice_name || 'Saved voice'} · ${Number(take.duration_seconds || 0).toFixed(2)} seconds. Using this take replaces the project voice and invalidates its captions and render.` : '';
  updateLocalVoiceControls();
  voiceRevisionsPanel?.refresh();
}
function renderVoiceProgress(operation) {
  const target = $('#voice-event-status');
  const labels = {
    queued: 'Waiting in the speech queue', starting: 'Preparing the voice job', waiting_resource: 'Waiting for the shared GPU',
    model_loading: 'Loading the voice model', model_loaded: 'Voice model reported loaded', paragraph: 'Generating speech passages', assembling: 'Assembling the audio',
    cancel_requested: 'Cancellation requested; waiting for confirmation', cancelled: 'Synthesis stopped', completed: 'Speech generation completed',
    failed: 'Speech generation failed', cancellation_unconfirmed: 'Cancellation has not been confirmed',
  };
  const events = (Array.isArray(operation?.job?.events) ? operation.job.events.slice(-128) : []).filter(event => event?.job_id === operation?.job?.id && Number.isSafeInteger(event.seq)
    && event.seq > 0 && voiceUUID.test(event.instance_id) && Object.hasOwn(labels, event.phase));
  const latest = events.reduce((result, event) => !result || event.seq > result.seq ? event : result, null);
  target.hidden = !latest;
  if (!latest) { target.textContent = ''; return; }
  const completed = latest.completed_passages, total = latest.total_passages;
  const counts = Number.isInteger(completed) && Number.isInteger(total) && total >= 1 && total <= 24 && completed >= 0 && completed <= total
    ? ` · ${completed}/${total} passages completed` : '';
  let label = latest.phase === 'model_loaded' && latest.warm_start === true ? 'Using the already loaded voice model' : labels[latest.phase];
  if (latest.phase === 'cancelled' && operation.status !== 'cancelled') label = 'MyVoice reported cancellation; awaiting final job confirmation';
  if (latest.phase === 'completed' && operation.status !== 'completed') label = 'MyVoice reported completed audio; checking the final job state';
  target.textContent = label + counts;
}
async function loadLocalVoiceState(epoch) {
  const id = localVoice.projectId;
  const result = await api(`/api/projects/${id}/voice/state`, { signal: localVoice.controller.signal });
  if (!voiceCurrent(epoch)) return;
  localVoice.plan = result.plan || null;
  localVoice.takes = (result.takes || []).filter(take => voiceUUID.test(take.take_id));
  if (result.operation) assignVoiceOperation(result.operation);
  else {
    const intent = voiceIntent(id);
    assignVoiceOperation(intent ? { ...intent, project_id: id, status: 'submission_unknown' } : null);
  }
  if (localVoice.plan?.engine) $('#voice-engine').value = localVoice.plan.engine;
  if (localVoice.plan?.plan?.mode) $('#voice-plan-mode').value = localVoice.plan.planning_mode ?? localVoice.plan.plan.mode;
  voiceDirectionDirty = false; voiceDirectionPanel?.refresh();
  localVoice.message = '';
  renderLocalVoice();
}
function scheduleVoicePoll(epoch) {
  clearTimeout(localVoice.timer);
  const operation = localVoice.operation;
  if (!voiceCurrent(epoch) || localVoice.busy || operation?.waiting_stopped || !['queued', 'running', 'cancel_requested'].includes(operation?.status)) return;
  if (Date.now() - localVoice.pollStarted > 20 * 60 * 1000) {
    localVoice.message = 'Automatic status checks paused after 20 minutes. MyVoice may continue; use Check saved operation to check again.'; renderLocalVoice(); return;
  }
  localVoice.timer = setTimeout(() => pollLocalVoice(epoch), 1200);
}
async function prepareCompletedVoice(epoch, { manual = false } = {}) {
  const operation = localVoice.operation;
  if (!voiceCurrent(epoch) || operation?.status !== 'completed' || operation.stale || (operation.waiting_stopped && !manual)
    || localVoice.preparing.has(operation.operation_id) || localVoice.takes.some(take => take.operation_id === operation.operation_id)) return;
  localVoice.preparing.add(operation.operation_id);
  const ownsBusy = !localVoice.busy;
  if (ownsBusy) localVoice.busy = true;
  localVoice.message = 'Checking and preparing the completed audio for audition…'; renderLocalVoice();
  try {
    const result = await api(`/api/projects/${localVoice.projectId}/voice/jobs/${operation.operation_id}/prepare-audio`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: localVoice.controller.signal,
    });
    if (!voiceCurrent(epoch)) return;
    if (result.take && voiceUUID.test(result.take.take_id)) {
      localVoice.takes = [result.take, ...localVoice.takes.filter(take => take.take_id !== result.take.take_id)];
      localVoice.selectedTake = result.take.take_id;
    }
    localVoice.message = 'A new voice take is ready. Listen before using it in the project.';
  } catch (error) {
    if (voiceCurrent(epoch)) localVoice.message = `${error.message} Use Check saved operation to retry preparing the audio.`;
  }
  if (voiceCurrent(epoch)) { if (ownsBusy) localVoice.busy = false; renderLocalVoice(); }
}
async function pollLocalVoice(epoch) {
  if (!voiceCurrent(epoch) || localVoice.busy || !localVoice.operation) return;
  try {
    const operation = await api(`/api/projects/${localVoice.projectId}/voice/jobs/${localVoice.operation.operation_id}`, { signal: localVoice.controller.signal });
    if (!voiceCurrent(epoch)) return;
    assignVoiceOperation(operation); localVoice.message = ''; renderLocalVoice();
    await prepareCompletedVoice(epoch);
    scheduleVoicePoll(epoch);
  } catch (error) {
    if (voiceCurrent(epoch)) { localVoice.message = `${error.message} Status checks paused; use Check saved operation to try again.`; renderLocalVoice(); }
  }
}
async function bindLocalVoice(project) {
  clearTimeout(localVoice.timer); localVoice.controller?.abort();
  const sameProject = localVoice.projectId === project?.id;
  localVoice.projectId = project?.id || null; localVoice.epoch++;
  const epoch = localVoice.epoch;
  localVoice.controller = new AbortController(); localVoice.timer = null; localVoice.plan = null; localVoice.operation = null;
  localVoice.takes = []; localVoice.selectedTake = null; localVoice.preparing = new Set(); localVoice.scriptHash = ''; localVoice.pollStarted = Date.now();
  if (!sameProject) localVoice.heard = new Set();
  localVoice.busy = Boolean(project); localVoice.message = project ? 'Loading the saved voice operation…' : '';
  renderLocalVoice();
  if (!project) return;
  try {
    const hash = await voiceScriptHash(project.package?.script || '');
    if (!voiceCurrent(epoch)) return;
    localVoice.scriptHash = hash;
    await loadLocalVoiceState(epoch);
  } catch (error) { if (voiceCurrent(epoch)) localVoice.message = error.message; }
  finally {
    if (voiceCurrent(epoch)) {
      localVoice.busy = false; renderLocalVoice(); scheduleVoicePoll(epoch);
      if (localVoice.operation?.status === 'completed') prepareCompletedVoice(epoch);
    }
  }
}
async function localVoiceAction(message, action) {
  if (localVoice.busy || !localVoice.projectId) return;
  const epoch = localVoice.epoch;
  clearTimeout(localVoice.timer); localVoice.busy = true; localVoice.message = message; renderLocalVoice();
  try { await action(epoch); }
  catch (error) {
    if (voiceCurrent(epoch)) {
      if (error.body?.operation_id) assignVoiceOperation(error.body);
      localVoice.message = error.message; renderLocalVoice();
    }
  } finally {
    if (voiceCurrent(epoch)) { localVoice.busy = false; renderLocalVoice(); scheduleVoicePoll(epoch); }
  }
}
async function prepareLocalVoicePlan(epoch) {
  if (!voiceScriptIsApproved()) throw new Error('Save and approve the current script before preparing local voice.');
  const text = state.project.package.script;
  const engine = $('#voice-engine').value, mode = $('#voice-plan-mode').value;
  const result = await api(`/api/projects/${localVoice.projectId}/voice/plan`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine, mode, ...(mode === 'narrative' ? voiceDirectionPanel?.settings() || {} : {}) }), signal: localVoice.controller.signal });
  if (!voiceCurrent(epoch)) return false;
  if (!voiceScriptIsApproved() || state.project.package.script !== text) throw new Error('The script changed during planning. Save and approve it before generating voice.');
  const hash = await voiceScriptHash(text);
  if (!voiceCurrent(epoch)) return false;
  if (!voiceScriptIsApproved() || state.project.package.script !== text) throw new Error('The script changed during planning. Save and approve it before generating voice.');
  localVoice.plan = result; localVoice.scriptHash = hash;
  voiceDirectionDirty = false; voiceDirectionPanel?.refresh();
  localVoice.message = 'Interpretation plan prepared. Review its passages or generate the approved script.'; renderLocalVoice();
  return true;
}
async function submitLocalVoice(epoch, retry = false) {
  if (!voiceScriptIsApproved()) throw new Error('Save and approve the current script before generating local voice.');
  if (!retry && !voicePlanIsCurrent() && !await prepareLocalVoicePlan(epoch)) return;
  if (!voiceCurrent(epoch)) return;
  let intent = retry ? localVoice.operation : { operation_id: crypto.randomUUID(), plan_id: localVoice.plan.plan_id };
  if (!intent || !voiceUUID.test(intent.operation_id) || !voiceUUID.test(intent.plan_id)) throw new Error('The saved voice operation is unavailable. Prepare a new plan.');
  // Keep the operation identity before sending a request that may be accepted
  // even if the connection closes before the response reaches this window.
  saveVoiceIntent(intent);
  assignVoiceOperation({ ...intent, status: 'submission_unknown' });
  localVoice.message = 'Sending the saved voice request to MyVoice…'; renderLocalVoice();
  let result;
  try {
    result = await api(`/api/projects/${localVoice.projectId}/voice/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan_id: intent.plan_id, operation_id: intent.operation_id }), signal: localVoice.controller.signal });
  } catch (error) {
    if (voiceCurrent(epoch) && error.body && !error.body.operation_id) {
      // A JSON refusal before Studio has a durable operation is distinct from
      // a dropped response after an upstream submission may have been accepted.
      assignVoiceOperation({ ...intent, status: 'failed', error: { code: error.body.code, detail: error.message } });
      try { localStorage.removeItem(voiceIntentKey(localVoice.projectId)); } catch {}
    }
    throw error;
  }
  if (!voiceCurrent(epoch)) return;
  assignVoiceOperation(result); localVoice.message = ''; renderLocalVoice();
  await prepareCompletedVoice(epoch);
}
$('#voice-plan-btn').addEventListener('click', () => localVoiceAction('Preparing the interpretation plan…', prepareLocalVoicePlan));
$('#voice-generate-btn').addEventListener('click', () => localVoiceAction('Preparing the approved script for MyVoice…', epoch => submitLocalVoice(epoch)));
$('#voice-retry-btn').addEventListener('click', () => localVoiceAction('Retrying the saved voice operation…', epoch => submitLocalVoice(epoch, true)));
$('#voice-refresh-btn').addEventListener('click', () => localVoiceAction('Checking the saved voice operation…', async epoch => {
  localVoice.preparing = new Set();
  await loadLocalVoiceState(epoch);
  if (!voiceCurrent(epoch)) return;
  if (localVoice.operation?.job) {
    const result = await api(`/api/projects/${localVoice.projectId}/voice/jobs/${localVoice.operation.operation_id}`, { signal: localVoice.controller.signal });
    if (!voiceCurrent(epoch)) return;
    assignVoiceOperation(result);
  }
  await prepareCompletedVoice(epoch, { manual: true }); localVoice.message ||= ''; renderLocalVoice();
}));
$('#voice-stop-waiting-btn').addEventListener('click', () => {
  if (!confirm('Stop waiting in Studio? An accepted MyVoice job may continue running. This does not cancel speech generation.')) return;
  localVoiceAction('Stopping the wait in Studio…', async epoch => {
    const result = await api(`/api/projects/${localVoice.projectId}/voice/jobs/${localVoice.operation.operation_id}/stop-waiting`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ acknowledge_continues: true }), signal: localVoice.controller.signal,
    });
    if (!voiceCurrent(epoch)) return;
    assignVoiceOperation(result); localVoice.message = ''; renderLocalVoice();
  });
});
$('#voice-cancel-btn').addEventListener('click', () => localVoiceAction('Requesting cancellation from MyVoice…', async epoch => {
  const operation = localVoice.operation;
  if (!operation?.job?.id || !['queued', 'running'].includes(operation.status)) return;
  try {
    const result = await api(`/api/projects/${localVoice.projectId}/voice/jobs/${operation.operation_id}/cancel`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: localVoice.controller.signal,
    });
    if (!voiceCurrent(epoch)) return;
    assignVoiceOperation(result); localVoice.message = ''; renderLocalVoice();
    if (localVoice.operation?.status === 'completed') await prepareCompletedVoice(epoch);
  } catch (error) {
    if (voiceCurrent(epoch)) {
      if (error.body?.operation_id) assignVoiceOperation(error.body);
      localVoice.message = `Cancellation is not confirmed. ${error.message} Use Check saved operation to check whether MyVoice stopped the job.`;
      renderLocalVoice();
    }
  }
}));
$('#voice-take-select').addEventListener('change', event => { localVoice.selectedTake = event.target.value; renderLocalVoice(); });
$('#voice-take-preview').addEventListener('play', () => { if (localVoice.selectedTake) localVoice.heard.add(localVoice.selectedTake); updateLocalVoiceControls(); });
$('#voice-adopt-btn').addEventListener('click', () => localVoiceAction('Using the auditioned voice take…', async epoch => {
  const takeId = localVoice.selectedTake;
  if (!voiceScriptIsApproved() || !localVoice.heard.has(takeId)) throw new Error('Listen to this take and keep the approved script unchanged before using it.');
  const result = await api(`/api/projects/${localVoice.projectId}/voice/takes/${takeId}/adopt`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auditioned: true }), signal: localVoice.controller.signal });
  if (!voiceCurrent(epoch)) return;
  setProject(result.project);
  notify('Voice take adopted. Align the captions to this recording before rendering.', 'success');
}));
for (const selector of ['#voice-engine', '#voice-plan-mode']) $(selector).addEventListener('change', () => {
  localVoice.message = 'Interpretation settings changed. Prepare a new plan before generating.'; renderLocalVoice();
});
document.addEventListener('input', event => { if (event.target.matches('#script-editor')) updateLocalVoiceControls(); });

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
  bindLocalVoice(null);
  drafts.beforeReplace();
  drafts.id = null; drafts.dirty.clear();
  state.project = null;
  workflowsPanel?.refresh(); experimentsPanel?.refresh(); presentationPanel?.refresh(); shortsReadinessPanel?.refresh(); publishPackPanel?.refresh(); voiceLeadTrimPanel?.refresh(); visualLayersPanel?.refresh(); storyToolsPanel?.refresh(); artistReelPanel?.refresh();
  localStorage.removeItem('art-story-video-project-id');

  const form = $('#project-form');
  if (form) {
    form.reset();
    if (form.elements.artist) form.elements.artist.value = '';
    if (form.elements.artwork_title) form.elements.artwork_title.value = '';
    if (form.elements.manual_notes) form.elements.manual_notes.value = '';
    if (form.elements.requested_seconds) form.elements.requested_seconds.value = '60';
    updateDurationHint();
    if (form.elements.format) form.elements.format.value = 'vertical';
    if (form.elements.image_rights_confirmed) form.elements.image_rights_confirmed.checked = false;
    if (form.elements.shorts_preset) form.elements.shorts_preset.checked = true;
    if ($('#shorts-preset-option')) $('#shorts-preset-option').hidden = false;

    const submitBtn = $('button[type="submit"]', form);
    if (submitBtn) submitBtn.textContent = 'Create project';
  }

  $('#workspace').hidden = true;
  $('#project-panel').open = true;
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

/** Shows which lines of the saved editorial notes Studio enforces. */
function renderDirectives(directives) {
  const node = $('#directives-status'); if (!node) return;
  const parts = [];
  if (directives?.hook) parts.push(`Hook ${directives.hook.exact ? '(exact)' : '(idea)'}: “${directives.hook.text}”`);
  if (directives?.ending) parts.push(`Ending ${directives.ending.exact ? '(exact)' : '(idea)'}: “${directives.ending.text}”`);
  if (directives?.title) parts.push(`Title: “${directives.title}”`);
  if (directives?.include?.length) parts.push(`Include: ${directives.include.join(', ')}`);
  if (directives?.avoid?.length) parts.push(`Avoid: ${directives.avoid.join(', ')}`);
  const missing = directives?.unsupported || [];
  const unmet = directives?.report?.script_unmet || [];
  node.hidden = !parts.length;
  node.textContent = parts.length ? `Studio checks · ${parts.join(' · ')}${missing.length ? ` — Not in your sources yet: ${missing.join(', ')}. Add a source that mentions it, or Studio will leave it out.` : ''}${unmet.length ? ` — Not in the current script: ${unmet.join(' · ')}.` : ''}` : '';
}

function setProject(project, preserveScroll = true) {
  const keptRenderControls = state.project?.id === project.id ? readControls(renderControlIds) : null;
  drafts.beforeReplace();
  stopCameraPreview();
  const currentScrollTop = window.scrollY;
  state.project = project;
  localStorage.setItem('art-story-video-project-id', project.id);
  api('/api/editor-state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ last_project_id: project.id }) }).catch(() => {});
  $('#workspace').hidden = false;
  $('#project-panel').open = false;
  $('#project-name').textContent = `${project.artist}${project.artwork_title ? ` — ${project.artwork_title}` : ''}`;
  $('#project-name').title = `${$('#project-name').textContent} · Project ${project.id.slice(0, 8)}`;
  $('#project-id').textContent = `Project ${project.id.slice(0, 8)}`;

  // Sync project data into the step 1 form
  const form = $('#project-form');
  if (form) {
    if (form.elements.artist) form.elements.artist.value = project.artist || '';
    if (form.elements.artwork_title) form.elements.artwork_title.value = project.artwork_title || '';
    if (form.elements.requested_seconds) form.elements.requested_seconds.value = String(project.requested_seconds || 60);
    updateDurationHint();
    if (form.elements.format) form.elements.format.value = project.format || 'vertical';
    if (form.elements.manual_notes) form.elements.manual_notes.value = project.manual_notes || '';
    renderDirectives(project.editorial_directives);
    if (form.elements.image_rights_confirmed) form.elements.image_rights_confirmed.checked = Boolean(project.image_rights_confirmed);
    if ($('#shorts-preset-option')) $('#shorts-preset-option').hidden = true;

    const submitBtn = $('button[type="submit"]', form);
    if (submitBtn) submitBtn.textContent = 'Save project settings';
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
  $('#copy-voice-script').hidden = !project.package?.script;
  $('#music-upload-label').textContent = project.music_source_name || project.music_filename || 'Upload selected track';
  const researchDownload = $('#research-download'); researchDownload.hidden = !project.research; researchDownload.href = `/api/projects/${project.id}/files/research.json`;
  const packageDownload = $('#package-download'); packageDownload.hidden = !project.package; packageDownload.href = `/api/projects/${project.id}/files/package.json`;
  renderResearch(project);
  let storyHost = $('#story-direction');
  if (!storyHost) { storyHost = document.createElement('article'); storyHost.id = 'story-direction'; storyHost.className = 'result-card'; $('#research-results').after(storyHost); }
  window.StoryDirector.mount(storyHost, { project, api, getProject: () => state.project, onSaved: setProject });
  renderPackage(project);
  renderOutput(project);
  hydrateControls(true);
  if (keptRenderControls) restoreControls(keptRenderControls);
  drafts.open(project.id);
  bindLocalVoice(project);
  loadRecentProjects();
  experimentsPanel?.refresh();
  workflowsPanel?.refresh();
  pronunciationPanel?.refresh();
  presentationPanel?.refresh();
  shortsReadinessPanel?.refresh();
  publishPackPanel?.refresh();
  voiceLeadTrimPanel?.refresh();
  visualLayersPanel?.refresh();
  storyToolsPanel?.refresh();
  artistReelPanel?.refresh();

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
  const researchWarnings = (Array.isArray(project.research?.warnings) ? project.research.warnings : []).map((warning) => `<p class="quality-warning">${escapeHtml(warning)}</p>`).join('');
  const sourceHtml = researchWarnings + ((project.research?.sources || []).map((source) => `<article class="source"><a href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">${escapeHtml(source.title)} ↗</a>${source.role === 'artwork' ? ' <span class="tag">About this artwork</span>' : ''}<p class="source-extract" tabindex="0">${escapeHtml(source.summary)}</p></article>`).join('') || '<p>No source extract found. Verify facts manually before writing historical claims.</p>');
  const analysis = project.analysis?.result || {};
  const regions = analysis.regions || [];
  const regionsHtml = regions.length ? `<article class="result-card"><h3>Verified focal regions</h3><p class="hint">Semantic suggestions refined with local saliency, face detection, and format-safe crops.</p><div class="region-list">${regions.map((region) => `<div class="region-item"><strong>${escapeHtml(region.label)}</strong><span>${Math.round(Number(region.confidence || 0) * 100)}% · ${escapeHtml(region.source || '')}</span></div>`).join('')}</div></article>` : '';
  const heatmapHtml = project.files?.analysis_heatmap ? `<article class="result-card"><h3>Local attention heatmap</h3><img class="art-preview" src="${escapeHtml(project.files.analysis_heatmap)}" alt="Detected visual attention heatmap" /><p class="hint">Warm areas contributed to the automatically refined focal points.</p></article>` : '';
  const aiLabel = project.analysis?.provider ? `${project.analysis.provider} · ${project.analysis.model || ''}` : (project.analysis?.model || 'unknown');
  target.innerHTML = `<div class="research-grid"><article class="result-card"><h3>Factual research sources</h3>${sourceHtml}</article><article class="result-card"><h3>What the model can see</h3><p class="hint"><strong>AI used:</strong> ${escapeHtml(aiLabel)}</p><p><strong>Subjects:</strong> ${escapeHtml((analysis.visible_subjects || []).join(', '))}</p><p><strong>Composition:</strong> ${escapeHtml(analysis.composition || '')}</p><p><strong>Palette & light:</strong> ${escapeHtml(analysis.palette_and_light || '')}</p><p><strong>Style observations:</strong></p><ul>${(analysis.style_observations || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul><p><strong>Details to verify before using as facts:</strong></p><ul>${(analysis.details_to_verify || []).map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul></article>${heatmapHtml}${regionsHtml}</div>`;
  const sourceEditor = document.createElement('details');
  sourceEditor.className = 'source-editor';
  sourceEditor.innerHTML = `<summary>Review and edit research sources</summary><p class="hint">Open the source and verify that it describes this artwork. Paste an excerpt from a museum, collection or other source you checked. Changing sources requires a new script.</p><div id="source-edit-list"></div><button type="button" id="add-research-source">Add source</button><button type="button" id="save-research-sources" class="primary">Save reviewed sources</button>`;
  target.append(sourceEditor);
  const appendSource = (source = {}) => {
    const row = document.createElement('div'); row.className = 'source-edit-row';
    row.innerHTML = `<label>Source title<input data-source="title" maxlength="300" value="${escapeHtml(source.title || '')}" /></label><label>Source link<input data-source="url" type="url" placeholder="https://museum.example/artwork" value="${escapeHtml(source.url || '')}" /></label><label class="wide">Verified excerpt<textarea data-source="summary" rows="4" maxlength="15000">${escapeHtml(source.summary || '')}</textarea></label><button type="button" class="remove-source">Remove source</button>`;
    $('.remove-source', row).addEventListener('click', () => row.remove());
    $('#source-edit-list').append(row);
  };
  (project.research?.sources || []).forEach(appendSource);
  $('#add-research-source').addEventListener('click', () => appendSource());
  $('#save-research-sources').addEventListener('click', async () => {
    const sources = [...target.querySelectorAll('.source-edit-row')].map((row) => Object.fromEntries([...row.querySelectorAll('[data-source]')].map((field) => [field.dataset.source, field.value])));
    try {
      setProject(await withBusy($('#save-research-sources'), 'Saving reviewed sources…', () => api(`/api/projects/${state.project.id}/research-sources`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sources }) })));
      notify('Reviewed sources saved. Generate a new script from these sources.', 'success');
    } catch (_) {}
  });
  const evidence = document.createElement('details'); evidence.className = 'source-editor evidence-editor';
  target.append(evidence);
  window.EvidenceEditor?.mount(evidence, { project, api, getProject: () => state.project,
    onSaved: updated => { setProject(updated); notify('Evidence saved. Review the script again before generating voice.', 'success'); } });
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
  row.dataset.pathFromZoom = beat.path_from_zoom ?? '';
  row.dataset.fromRegionId = beat.from_region_id || '';
  row.dataset.shotSize = beat.shot_size || '';
  row.dataset.transition = beat.transition || (/cut/.test(beat.edit_instruction || '') ? 'hard_cut' : 'continuous');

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
  const movementDescriptions = {
    hook_reveal: 'Starts close and reveals the chosen composition.',
    slow_push: 'A clearly visible, slow zoom toward the subject.',
    micro_push: 'A very small push for intimate details and quiet lines.',
    ambient_drift: 'A gentle side-to-side floating frame around one subject.',
    continuous_reframe: 'Travels smoothly from the previous framing to this one.',
    guided_pan: 'Sweeps across the artwork and arrives on this detail.',
    action_track: 'Tracks from a verified gesture or tool to its action point.',
    motivated_cut: 'Cuts immediately to this framing, then keeps it subtly alive.',
    detail_cut: 'Cuts instantly to a macro view and adds a short punch-in.',
    slow_pullback: 'Begins close and slowly opens to reveal more context.',
  };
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
    <label>Entry transition
      <select data-field="transition">
        <option value="continuous" ${row.dataset.transition !== 'hard_cut' ? 'selected' : ''}>Flow from previous</option>
        <option value="hard_cut" ${row.dataset.transition === 'hard_cut' ? 'selected' : ''}>Cut, then move</option>
      </select>
    </label>
    <button type="button" class="remove-beat">Remove</button>
    <label class="checkbox beat-whole"><input data-field="framing" type="checkbox" ${beat.framing === 'whole' ? 'checked' : ''} /> Whole painting — the frame shows the entire artwork on a blurred backdrop (zoom and position are ignored)</label>
    <div class="beat-motion-help"><strong>${escapeHtml(movementOptions.find(([value]) => value === selectedInstruction)?.[1] || 'Camera movement')}:</strong> <span>${escapeHtml(movementDescriptions[selectedInstruction] || '')}</span></div>
    <div class="beat-effect-accents" hidden></div>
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
      updateCameraEffectBadges();
      updateFocalMapPins();
      drawCanvasPreviewFrame(state.previewTime);
    });
  });
  $('[data-field="edit_instruction"]', row)?.addEventListener('change', (event) => {
    const value = event.target.value;
    const transition = $('[data-field="transition"]', row);
    if (/cut/.test(value)) transition.value = 'hard_cut';
    else if (/cut/.test(row.dataset.previousMotion || currentInstruction)) transition.value = 'continuous';
    row.dataset.previousMotion = value;
    const help = $('.beat-motion-help', row);
    if (help) help.innerHTML = `<strong>${escapeHtml(movementOptions.find(([item]) => item === value)?.[1] || 'Camera movement')}:</strong> <span>${escapeHtml(movementDescriptions[value] || '')}</span>`;
  });
  $('[data-field="transition"]', row)?.addEventListener('change', (event) => {
    const movement = $('[data-field="edit_instruction"]', row);
    if (event.target.value === 'continuous' && /cut/.test(movement.value)) {
      movement.value = movement.value === 'detail_cut' ? 'micro_push' : 'continuous_reframe';
      movement.dispatchEvent(new Event('change', { bubbles: true }));
    }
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
    framing: $('[data-field="framing"]', row)?.checked ? 'whole' : undefined,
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
    path_from_zoom: row.dataset.pathFromZoom ? Number(row.dataset.pathFromZoom) : undefined,
    from_region_id: row.dataset.fromRegionId || undefined,
    shot_size: row.dataset.shotSize || undefined,
    transition: $('[data-field="transition"]', row)?.value || row.dataset.transition || 'continuous',
  };
}

function effectRow(effect = {}) {
  const row = document.createElement('div');
  row.className = 'effect-row';
  row.dataset.effectId = effect.id || `spotlight-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  row._effectSource = { ...effect };
  row.dataset.origin = effect.origin === 'ai' ? 'ai' : 'manual';
  row.dataset.maskFilename = effect.mask_filename || '';
  row.dataset.maskUrl = effect.mask_url || '';
  row.dataset.maskDirty = effect.mask_dirty ? 'true' : 'false';
  row.dataset.maskReport = JSON.stringify(effect.mask_report || null);
  row.dataset.positivePoints = JSON.stringify(effect.positive_points || []);
  row.dataset.negativePoints = JSON.stringify(effect.negative_points || []);
  row.dataset.selectionBox = effect.selection_box ? JSON.stringify(effect.selection_box) : '';
  const regions = (state.project?.analysis?.result?.regions || []).filter((region) => region.id !== 'region-overview');
  const options = `<option value="" ${!effect.region_id ? 'selected' : ''}>Draw your own selection</option>` + regions.map((region) => `<option value="${escapeHtml(region.id)}" ${region.id === effect.region_id ? 'selected' : ''}>${escapeHtml(region.label)}</option>`).join('');
  row.innerHTML = `
    <div class="effect-card-heading"><div><strong>Color spotlight</strong><span class="effect-origin-badge">${effect.origin === 'ai' ? 'AI planned' : 'Manual'}</span><span class="effect-ready-badge"></span></div><button type="button" class="remove-effect remove-beat">Remove spotlight</button></div>
    ${effect.reason || effect.narration_excerpt ? `<div class="effect-director-note">${effect.narration_excerpt ? `<span class="effect-narration">“${escapeHtml(effect.narration_excerpt)}”</span>` : ''}${effect.reason ? `<span>${escapeHtml(effect.reason)}</span>` : ''}</div>` : ''}
    <div class="effect-selection-tools">
      <label class="effect-object">1. Choose the subject<select data-effect-field="region_id">${options}</select></label>
      <div class="effect-refine"><button type="button" class="draw-selection-box">Draw object box</button><button type="button" class="positive-point">+ Keep area</button><button type="button" class="negative-point">- Remove area</button><button type="button" class="clear-points">Clear points</button><button type="button" class="build-effect-mask primary">${effect.mask_filename ? 'Rebuild selection' : 'Create selection'}</button></div>
    </div>
    <div class="effect-status" role="status" aria-live="polite"></div>
    <div class="effect-comparison ${effect.mask_filename ? '' : 'awaiting-mask'}">
      <figure><figcaption>Subject selection</figcaption><canvas class="effect-selection-canvas" aria-label="Draw a box or click to refine the subject"></canvas><small>Green stays in color. Draw a close box, then use Keep / Remove to correct edges.</small></figure>
      <figure><figcaption class="effect-result-heading">Finished look <button type="button" class="effect-compare-original" aria-pressed="false">Show original</button></figcaption><canvas class="effect-result-canvas" aria-label="Full-strength spotlight preview"></canvas><small>Full-strength look. Preview moment shows the camera framing; use the player to watch the fade.</small></figure>
      <div class="effect-empty-preview">Draw a box around the subject, then press <strong>Create selection</strong>.</div>
    </div>
    <div class="effect-timing-settings"><strong>2. Set the moment</strong>
      <label>Start (s)<input data-effect-field="start_seconds" type="number" min="0" max="600" step="0.1" value="${Number(effect.start_seconds ?? state.previewTime ?? 0).toFixed(2)}" /></label>
      <label>End (s)<input data-effect-field="end_seconds" type="number" min="0" max="600" step="0.1" value="${Number(effect.end_seconds ?? ((state.previewTime || 0) + 3)).toFixed(2)}" /></label>
      <label>Fade in / out (s)<input data-effect-field="fade_seconds" type="number" min="0.01" max="1.5" step="0.01" value="${Number(effect.fade_seconds ?? .45)}" /></label>
      <div class="effect-timing-tools"><button type="button" class="effect-start-now">Start = playhead</button><button type="button" class="effect-end-now">End = playhead</button><button type="button" class="effect-use-phrase">Align to spoken phrase</button><button type="button" class="effect-preview-moment">Preview moment</button><span class="effect-once-label"></span></div>
    </div>
    <div class="effect-look-settings"><strong>3. Adjust the look</strong>
      <label>Look preset<select class="effect-preset"><option value="">Custom</option><option value="gentle">Gentle</option><option value="balanced">Balanced</option><option value="dramatic">Dramatic</option></select></label>
      <label>Background grayscale <span class="grayscale-value"></span><input data-effect-field="background_grayscale" type="range" min="0" max="100" step="5" value="${Math.round((1 - Number(effect.background_saturation ?? .15)) * 100)}" /></label>
      <label>Background dimming <span class="darkness-value"></span><input data-effect-field="background_darkness" type="range" min="0" max="0.5" step="0.01" value="${Number(effect.background_darkness ?? .08)}" /></label>
      <label>Edge softness <span class="feather-value"></span><input data-effect-field="edge_feather" type="range" min="0" max="40" step="1" value="${Number(effect.edge_feather ?? 4)}" /></label>
    </div>
    <label class="checkbox effect-snap"><input data-effect-field="snap_camera" type="checkbox" ${effect.snap_camera ? 'checked' : ''} /> Also cut camera to this object when building the selection</label>
  `;
  row.querySelectorAll('input, select[data-effect-field]').forEach((input) => input.addEventListener('input', () => {
    markEffectManuallyEdited(row);
    if (['background_grayscale', 'background_darkness', 'edge_feather', 'fade_seconds'].includes(input.dataset.effectField)) $('.effect-preset', row).value = '';
    updateEffectControlLabels(row);
    if (['start_seconds', 'end_seconds', 'fade_seconds'].includes(input.dataset.effectField)) updateEffectOnceLabel(row);
    updateCameraEffectBadges(); drawCanvasPreviewFrame(state.previewTime); renderEffectPreview(row);
  }));
  $('[data-effect-field="region_id"]', row).addEventListener('change', () => {
    const selectedRegion = (state.project?.analysis?.result?.regions || []).find((region) => region.id === $('[data-effect-field="region_id"]', row).value);
    row._effectSource.object_label = selectedRegion?.label || 'Selected object';
    row.dataset.selectionBox = '';
    row.dataset.positivePoints = '[]'; row.dataset.negativePoints = '[]';
    markEffectSelectionDirty(row);
  });
  $('.effect-preset', row).addEventListener('change', (event) => {
    const preset = visualEffects?.EFFECT_PRESETS[event.target.value];
    if (!preset) return;
    markEffectManuallyEdited(row);
    $('[data-effect-field="background_grayscale"]', row).value = Math.round((1 - preset.background_saturation) * 100);
    for (const key of ['background_darkness', 'edge_feather', 'fade_seconds']) $(`[data-effect-field="${key}"]`, row).value = preset[key];
    updateEffectControlLabels(row); updateEffectOnceLabel(row); renderEffectPreview(row); drawCanvasPreviewFrame(state.previewTime); drafts.mark('package');
  });
  $('.effect-compare-original', row).addEventListener('click', (event) => {
    const showOriginal = event.currentTarget.getAttribute('aria-pressed') !== 'true';
    event.currentTarget.setAttribute('aria-pressed', String(showOriginal));
    event.currentTarget.textContent = showOriginal ? 'Show effect' : 'Show original';
    renderEffectPreview(row);
  });
  $('.remove-effect', row).addEventListener('click', () => {
    if (state.activeEffectRow === row) { state.activeEffectRow = null; state.maskEditMode = null; state.selectionBoxMode = false; state.selectionDrag = null; }
    row.remove(); updateEffectListState(); updateFocalMapPins(); drawCanvasPreviewFrame(state.previewTime);
  });
  $('.build-effect-mask', row).addEventListener('click', () => generateEffectMask(row));
  $('.draw-selection-box', row).addEventListener('click', () => beginSelectionBox(row));
  $('.effect-start-now', row).addEventListener('click', () => setEffectStartFromPlayhead(row));
  $('.effect-end-now', row).addEventListener('click', () => setEffectEndFromPlayhead(row));
  $('.effect-use-phrase', row).addEventListener('click', () => setEffectFromCurrentPhrase(row));
  $('.effect-preview-moment', row).addEventListener('click', () => previewEffectMoment(row));
  $('.positive-point', row).addEventListener('click', () => beginMaskPointEdit(row, 'positive'));
  $('.negative-point', row).addEventListener('click', () => beginMaskPointEdit(row, 'negative'));
  $('.clear-points', row).addEventListener('click', () => {
    if (!JSON.parse(row.dataset.positivePoints || '[]').length && !JSON.parse(row.dataset.negativePoints || '[]').length) return;
    row.dataset.positivePoints = '[]'; row.dataset.negativePoints = '[]'; state.maskEditMode = null;
    row.querySelectorAll('.positive-point,.negative-point').forEach((button) => button.classList.remove('active-tool'));
    updateFocalMapPins(); markEffectSelectionDirty(row);
  });
  $('.effect-selection-canvas', row).addEventListener('click', (event) => addMaskPointFromCanvas(row, event));
  $('.effect-selection-canvas', row).addEventListener('pointerdown', (event) => startSelectionBox(row, event));
  $('.effect-selection-canvas', row).addEventListener('pointermove', (event) => moveSelectionBox(row, event));
  $('.effect-selection-canvas', row).addEventListener('pointerup', (event) => finishSelectionBox(row, event));
  $('.effect-selection-canvas', row).addEventListener('pointercancel', () => {
    if (state.selectionDrag?.row === row) { row.dataset.selectionBox = state.selectionDrag.previousBox; state.selectionDrag = null; renderEffectPreview(row); }
  });
  updateEffectControlLabels(row); updateEffectStatus(row); updateEffectOnceLabel(row);
  queueMicrotask(() => { renderEffectPreview(row); updateEffectListState(); });
  return row;
}

function updateEffectControlLabels(row) {
  $('.grayscale-value', row).textContent = `${$('[data-effect-field="background_grayscale"]', row).value}%`;
  $('.darkness-value', row).textContent = `${Math.round(Number($('[data-effect-field="background_darkness"]', row).value) * 100)}%`;
  $('.feather-value', row).textContent = $('[data-effect-field="edge_feather"]', row).value;
  if (visualEffects) {
    const effect = readEffectRow(row);
    $('.effect-preset', row).value = Object.entries(visualEffects.EFFECT_PRESETS).find(([, preset]) => Object.entries(preset).every(([key, value]) => Math.abs(effect[key] - value) < .001))?.[0] || '';
  }
}

function updateEffectStatus(row, error = '') {
  const ready = Boolean(row.dataset.maskFilename);
  const dirty = row.dataset.maskDirty === 'true';
  const report = JSON.parse(row.dataset.maskReport || 'null');
  const badge = $('.effect-ready-badge', row);
  badge.textContent = dirty ? 'Rebuild needed' : ready ? 'Selection ready' : 'Select a subject';
  badge.dataset.status = dirty ? 'pending' : ready ? 'ready' : 'empty';
  const status = $('.effect-status', row);
  status.classList.toggle('effect-status-warning', Boolean(error || dirty || report?.manual_review_recommended));
  let message = !ready ? 'Draw a close box around one subject, then create the selection.' : dirty ? 'Selection changes are pending. Preview shows the previous selection; rebuild before exporting.' : 'Selection ready. Check the green edges and the finished look before saving.';
  if (ready && !dirty && report?.warnings?.length) message += ` ${report.warnings.join(' ')}`;
  if (error) message = `${error} ${ready ? 'Your previous selection is preserved.' : 'Adjust the box or correction points, then try again.'}`;
  status.textContent = message;
  $('.build-effect-mask', row).textContent = ready ? 'Rebuild selection' : 'Create selection';
}

function markEffectSelectionDirty(row) {
  markEffectManuallyEdited(row);
  row.dataset.maskDirty = 'true';
  updateEffectStatus(row); renderEffectPreview(row); drafts.mark('package');
}

function markEffectManuallyEdited(row) {
  const wasAI = row.dataset.origin === 'ai';
  row.dataset.origin = 'manual';
  if (wasAI) {
    row._effectSource.ai_review = null;
    const badge = $('.effect-origin-badge', row);
    if (badge) badge.textContent = 'Edited · kept on replan';
  }
}

function updateCameraEffectBadges() {
  const effectList = $('#effect-list');
  const effects = effectList ? [...effectList.querySelectorAll('.effect-row')].map(readEffectRow) : (state.project?.package?.visual_effects || []);
  document.querySelectorAll('#beat-list .beat-row').forEach((row) => {
    const badge = $('.beat-effect-accents', row);
    if (!badge) return;
    const beat = readBeatRow(row);
    const overlaps = effects.filter((effect) => effect.end_seconds > beat.start_seconds && effect.start_seconds < beat.end_seconds);
    badge.hidden = overlaps.length === 0;
    badge.replaceChildren();
    for (const effect of overlaps) {
      const item = document.createElement('span');
      item.textContent = `Color accent: ${effect.object_label || 'Selected object'} · ${Math.max(beat.start_seconds, effect.start_seconds).toFixed(1)}–${Math.min(beat.end_seconds, effect.end_seconds).toFixed(1)}s${effect.mask_dirty || !effect.mask_filename ? ' · Selection pending' : ''}`;
      badge.append(item);
    }
  });
}

function renderEffectsPlanReport() {
  const panel = $('#ai-effects-report');
  if (!panel) return;
  const report = state.project?.effects_report;
  panel.hidden = !report;
  if (!report) return;
  panel.dataset.status = report.status || '';
  const accepted = Math.max(0, Number(report.accepted) || 0);
  const title = report.status === 'off' ? 'AI accent planning is off' : report.status === 'unavailable' ? 'AI accents could not be completed' : accepted ? `${accepted} AI color accent${accepted === 1 ? '' : 's'} ready` : 'No extra color accents needed';
  const message = report.message || (report.status === 'complete' ? 'Only useful moments with a clean subject selection are added. Your manual effects are kept.' : 'Your existing effects are kept.');
  const skipped = Array.isArray(report.skipped) ? report.skipped : [];
  panel.innerHTML = `<strong>${escapeHtml(title)}</strong><p>${escapeHtml(message)}</p>${skipped.length ? `<details><summary>${skipped.length} candidate${skipped.length === 1 ? '' : 's'} skipped</summary><ul>${skipped.map((item) => `<li><strong>${escapeHtml(item.object_label || 'Candidate')}:</strong> ${escapeHtml(item.reason || 'Not suitable for a clean accent.')}</li>`).join('')}</ul></details>` : ''}`;
}

function effectSelectionSignature(row) {
  return JSON.stringify([row.dataset.selectionBox, row.dataset.positivePoints, row.dataset.negativePoints, $('[data-effect-field="region_id"]', row)?.value]);
}

function updateEffectListState() {
  const rows = [...document.querySelectorAll('#effect-list .effect-row')];
  if ($('#effects-empty-state')) $('#effects-empty-state').hidden = rows.length > 0;
  if ($('#effects-count')) $('#effects-count').textContent = rows.length ? `${rows.length} spotlight${rows.length === 1 ? '' : 's'}` : 'Optional';
  updateCameraEffectBadges();
}

function updateEffectOnceLabel(row) {
  const start = Number($('[data-effect-field="start_seconds"]', row)?.value || 0);
  const end = Number($('[data-effect-field="end_seconds"]', row)?.value || 0);
  const label = $('.effect-once-label', row);
  const duration = end - start;
  const fade = Number($('[data-effect-field="fade_seconds"]', row)?.value ?? .45);
  if (label) {
    label.textContent = duration > 0 ? `${duration.toFixed(1)}s on screen${duration < 1.5 ? ' · Very brief' : ''}${duration > 0 && fade * 2 > duration ? ' · Fade fits this moment' : ''}` : 'End must be after start';
    label.classList.toggle('effect-status-warning', duration < 1.5);
  }
}

function setEffectStartFromPlayhead(row) {
  markEffectManuallyEdited(row);
  const startInput = $('[data-effect-field="start_seconds"]', row);
  const endInput = $('[data-effect-field="end_seconds"]', row);
  const oldDuration = Math.max(.1, Number(endInput.value) - Number(startInput.value));
  const start = Math.max(0, Math.min(getCameraTimelineDuration() - .1, Number(state.previewTime || 0)));
  startInput.value = start.toFixed(1); endInput.value = Math.min(getCameraTimelineDuration(), start + oldDuration).toFixed(1);
  updateEffectOnceLabel(row); updateCameraEffectBadges(); drawCanvasPreviewFrame(state.previewTime);
}

function setEffectEndFromPlayhead(row) {
  const start = Number($('[data-effect-field="start_seconds"]', row).value);
  const end = Number(state.previewTime || 0);
  if (end <= start + 0.1) return notify('Move the playhead after the effect start, then set the end.', 'error');
  markEffectManuallyEdited(row);
  $('[data-effect-field="end_seconds"]', row).value = end.toFixed(1);
  updateEffectOnceLabel(row); updateCameraEffectBadges(); drawCanvasPreviewFrame(state.previewTime);
}

function setEffectFromCurrentPhrase(row) {
  const phrase = previewCaptionAt(Number(state.previewTime || 0), state.project?.format === 'vertical');
  if (!phrase) return notify('Generate voice-aligned captions first, or set Start and End from the playhead.', 'error');
  markEffectManuallyEdited(row);
  const timing = visualEffects.suggestEffectTiming(state.previewTime, getCameraTimelineDuration(), phrase);
  $('[data-effect-field="start_seconds"]', row).value = timing.start_seconds.toFixed(2);
  $('[data-effect-field="end_seconds"]', row).value = timing.end_seconds.toFixed(2);
  updateEffectOnceLabel(row); updateCameraEffectBadges(); drawCanvasPreviewFrame(state.previewTime);
  notify(`Spotlight begins with: “${phrase.words.join(' ')}”`, 'success');
}

function previewEffectMoment(row) {
  const effect = readEffectRow(row);
  state.previewTime = Math.max(0, (effect.start_seconds + effect.end_seconds) / 2);
  const audio = $('#audio-preview');
  if (audio?.duration) audio.currentTime = Math.min(audio.duration, state.previewTime);
  drawCanvasPreviewFrame(state.previewTime);
  $('#camera-canvas')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function beginMaskPointEdit(row, mode) {
  state.activeEffectRow = row;
  state.maskEditMode = mode;
  state.selectionBoxMode = false;
  document.querySelectorAll('.draw-selection-box,.positive-point,.negative-point').forEach((button) => button.classList.remove('active-tool'));
  $(`.${mode === 'positive' ? 'positive' : 'negative'}-point`, row)?.classList.add('active-tool');
  updateFocalMapPins();
  notify(mode === 'positive' ? 'Click the left preview on a part that must remain colored.' : 'Click the left preview on an area that must become gray.', 'info');
}

function beginSelectionBox(row) {
  state.activeEffectRow = row;
  state.selectionBoxMode = true;
  state.maskEditMode = null;
  document.querySelectorAll('.draw-selection-box,.positive-point,.negative-point').forEach((button) => button.classList.remove('active-tool'));
  $('.draw-selection-box', row).classList.add('active-tool');
  notify('Drag a tight rectangle around exactly one object in the left preview.', 'info');
}

function canvasPoint(canvas, event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
  };
}

function startSelectionBox(row, event) {
  if (!state.selectionBoxMode || state.activeEffectRow !== row) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture?.(event.pointerId);
  const point = canvasPoint(event.currentTarget, event);
  state.selectionDrag = { row, start: point, current: point, moved: false, previousBox: row.dataset.selectionBox };
}

function moveSelectionBox(row, event) {
  if (!state.selectionDrag || state.selectionDrag.row !== row) return;
  state.selectionDrag.current = canvasPoint(event.currentTarget, event);
  state.selectionDrag.moved = true;
  row.dataset.selectionBox = JSON.stringify(boxFromDrag(state.selectionDrag));
  renderEffectPreview(row);
}

function boxFromDrag(drag) {
  const x = Math.min(drag.start.x, drag.current.x); const y = Math.min(drag.start.y, drag.current.y);
  return { x, y, width: Math.abs(drag.current.x - drag.start.x), height: Math.abs(drag.current.y - drag.start.y) };
}

function finishSelectionBox(row, event) {
  if (!state.selectionDrag || state.selectionDrag.row !== row) return;
  const box = boxFromDrag(state.selectionDrag);
  const previousBox = state.selectionDrag.previousBox;
  state.selectionDrag = null; state.selectionBoxMode = false;
  $('.draw-selection-box', row).classList.remove('active-tool');
  row.dataset.suppressMaskClick = '1';
  if (box.width < 0.015 || box.height < 0.015) { row.dataset.selectionBox = previousBox; renderEffectPreview(row); return notify('Draw a larger box around the object.', 'error'); }
  row.dataset.selectionBox = JSON.stringify(box);
  row.dataset.positivePoints = '[]';
  row.dataset.negativePoints = '[]';
  markEffectSelectionDirty(row);
  event.preventDefault();
}

function addMaskPointFromCanvas(row, event) {
  if (row.dataset.suppressMaskClick === '1') { row.dataset.suppressMaskClick = ''; return; }
  if (!state.maskEditMode || state.activeEffectRow !== row) {
    notify('First choose Keep point or Remove point.', 'info');
    return;
  }
  if (state.selectionDrag?.moved) return;
  const canvas = event.currentTarget;
  const rect = canvas.getBoundingClientRect();
  const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  const key = state.maskEditMode === 'positive' ? 'positivePoints' : 'negativePoints';
  const points = JSON.parse(row.dataset[key] || '[]');
  points.push({ x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) });
  row.dataset[key] = JSON.stringify(points.slice(-30));
  renderEffectPreview(row);
  updateFocalMapPins();
  markEffectSelectionDirty(row);
}

function loadEffectMask(url, onReady) {
  if (!url) return null;
  let image = state.effectMasks.get(url);
  if (!image) {
    image = new Image();
    state.effectMasks.set(url, image);
    image.onload = onReady;
    image.src = url.includes('?') ? url : `${url}?v=${Date.now()}`;
  }
  return image;
}

function alphaMaskFor(url, maskImage) {
  if (!url || !maskImage?.complete || !maskImage.naturalWidth) return null;
  const cached = state.effectAlphaMasks.get(url);
  if (cached) return cached;
  const canvas = document.createElement('canvas');
  canvas.width = maskImage.naturalWidth; canvas.height = maskImage.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(maskImage, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let index = 0; index < pixels.data.length; index += 4) {
    const luminance = pixels.data[index];
    pixels.data[index] = 255; pixels.data[index + 1] = 255; pixels.data[index + 2] = 255;
    pixels.data[index + 3] = luminance;
  }
  context.putImageData(pixels, 0, 0);
  state.effectAlphaMasks.set(url, canvas);
  return canvas;
}

function renderEffectPreview(row) {
  const selectionCanvas = $('.effect-selection-canvas', row);
  const resultCanvas = $('.effect-result-canvas', row);
  const comparison = $('.effect-comparison', row);
  const image = state.previewImage;
  const effect = readEffectRow(row);
  if (!selectionCanvas || !resultCanvas || !comparison || !image?.complete || !image.naturalWidth) {
    comparison?.classList.add('awaiting-mask');
    return;
  }
  const mask = effect.mask_url ? loadEffectMask(effect.mask_url, () => renderEffectPreview(row)) : null;
  const maskReady = Boolean(mask?.complete && mask.naturalWidth);
  const alphaMask = maskReady ? alphaMaskFor(effect.mask_url, mask) : null;
  comparison.classList.toggle('awaiting-mask', !maskReady);
  const width = 520;
  const height = Math.max(1, Math.round(width * image.naturalHeight / image.naturalWidth));
  [selectionCanvas, resultCanvas].forEach((canvas) => { canvas.width = width; canvas.height = height; });

  const selectionCtx = selectionCanvas.getContext('2d');
  selectionCtx.drawImage(image, 0, 0, width, height);
  if (maskReady) {
    const overlay = document.createElement('canvas'); overlay.width = width; overlay.height = height;
    const overlayCtx = overlay.getContext('2d');
    overlayCtx.fillStyle = 'rgba(34,197,94,.48)'; overlayCtx.fillRect(0, 0, width, height);
    overlayCtx.globalCompositeOperation = 'destination-in'; overlayCtx.drawImage(alphaMask, 0, 0, width, height);
    selectionCtx.drawImage(overlay, 0, 0);
  }
  const selectionBox = effect.selection_box || (() => {
    const region = (state.project?.analysis?.result?.regions || []).find((item) => item.id === effect.region_id);
    return region ? { x: region.x, y: region.y, width: region.width, height: region.height } : null;
  })();
  if (selectionBox) {
    selectionCtx.strokeStyle = effect.selection_box ? '#38bdf8' : '#f59e0b';
    selectionCtx.lineWidth = 4;
    selectionCtx.setLineDash([10, 7]);
    selectionCtx.strokeRect(Number(selectionBox.x) * width, Number(selectionBox.y) * height, Number(selectionBox.width) * width, Number(selectionBox.height) * height);
    selectionCtx.setLineDash([]);
  }
  [['positivePoints', '#16a34a', '+'], ['negativePoints', '#dc2626', '-']].forEach(([key, color, symbol]) => {
    JSON.parse(row.dataset[key] || '[]').forEach((point) => {
      const px = Number(point.x) * width; const py = Number(point.y) * height;
      selectionCtx.beginPath(); selectionCtx.arc(px, py, 10, 0, Math.PI * 2);
      selectionCtx.fillStyle = color; selectionCtx.fill(); selectionCtx.strokeStyle = '#fff'; selectionCtx.lineWidth = 2; selectionCtx.stroke();
      selectionCtx.fillStyle = '#fff'; selectionCtx.font = 'bold 15px sans-serif'; selectionCtx.textAlign = 'center'; selectionCtx.textBaseline = 'middle'; selectionCtx.fillText(symbol, px, py);
    });
  });

  const resultCtx = resultCanvas.getContext('2d');
  resultCtx.drawImage(image, 0, 0, width, height);
  const original = $('.effect-compare-original', row)?.getAttribute('aria-pressed') === 'true';
  if (maskReady) {
    if (!original) paintSelectiveColor(resultCtx, resultCanvas, { srcX: 0, srcY: 0, srcW: image.naturalWidth, srcH: image.naturalHeight }, [{ effect, alphaMask, strength: 1 }]);
  } else {
    resultCtx.fillStyle = 'rgba(15,23,42,.72)'; resultCtx.fillRect(0, 0, width, height);
    resultCtx.fillStyle = '#fff'; resultCtx.font = 'bold 20px sans-serif'; resultCtx.textAlign = 'center';
    resultCtx.fillText('Select a subject to preview the look', width / 2, height / 2);
    $('.effect-empty-preview', row).textContent = 'Draw a close box around one subject, then create the selection. Keep / Remove clicks are optional corrections.';
  }

}

function renderAllEffectPreviews() {
  document.querySelectorAll('.effect-row').forEach(renderEffectPreview);
}

function readEffectRow(row) {
  const regionId = $('[data-effect-field="region_id"]', row)?.value || '';
  const region = (state.project?.analysis?.result?.regions || []).find((item) => item.id === regionId);
  return {
    id: row.dataset.effectId,
    origin: row.dataset.origin === 'ai' ? 'ai' : 'manual',
    narration_excerpt: row._effectSource?.narration_excerpt || '',
    reason: row._effectSource?.reason || '',
    ai_review: row.dataset.origin === 'ai' ? row._effectSource?.ai_review || null : null,
    type: 'selective_color_focus',
    start_seconds: Number($('[data-effect-field="start_seconds"]', row)?.value || 0),
    end_seconds: Number($('[data-effect-field="end_seconds"]', row)?.value || 1),
    object_label: row._effectSource?.object_label || region?.label || 'Selected object', region_id: regionId,
    mask_filename: row.dataset.maskFilename || null,
    mask_url: row.dataset.maskUrl || null,
    mask_dirty: row.dataset.maskDirty === 'true',
    mask_report: JSON.parse(row.dataset.maskReport || 'null'),
    background_saturation: 1 - (Number($('[data-effect-field="background_grayscale"]', row)?.value || 100) / 100),
    background_darkness: Number($('[data-effect-field="background_darkness"]', row)?.value || 0),
    edge_feather: Number($('[data-effect-field="edge_feather"]', row)?.value ?? 4),
    fade_seconds: Number($('[data-effect-field="fade_seconds"]', row)?.value ?? .45),
    snap_camera: Boolean($('[data-effect-field="snap_camera"]', row)?.checked),
    positive_points: JSON.parse(row.dataset.positivePoints || '[]'),
    negative_points: JSON.parse(row.dataset.negativePoints || '[]'),
    selection_box: row.dataset.selectionBox ? JSON.parse(row.dataset.selectionBox) : null,
  };
}

async function generateEffectMask(row) {
  const button = $('.build-effect-mask', row);
  const effect = readEffectRow(row);
  if (!effect.selection_box && !effect.region_id) return notify('Press Draw object box and drag around the subject first.', 'error');
  markEffectManuallyEdited(row);
  const signature = effectSelectionSignature(row);
  const projectId = state.project.id;
  try {
    const result = await withBusy(button, 'Segmenting object…', () => api(`/api/projects/${state.project.id}/effects/segment`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ effect_id: effect.id, region_id: effect.region_id, box: effect.selection_box, positive_points: effect.positive_points, negative_points: effect.negative_points })
    }));
    if (!row.isConnected || state.project?.id !== projectId) return;
    row.dataset.maskFilename = result.mask_filename;
    row.dataset.maskUrl = result.mask_url;
    row.dataset.maskReport = JSON.stringify(result.report || null);
    row.dataset.maskDirty = effectSelectionSignature(row) === signature ? 'false' : 'true';
    state.effectMasks.delete(result.mask_url);
    state.effectAlphaMasks.delete(result.mask_url);
    updateEffectStatus(row);
    renderEffectPreview(row);
    drafts.mark('package');
    if (effect.snap_camera && row.dataset.maskDirty !== 'true') snapCameraToEffect(readEffectRow(row));
    drawCanvasPreviewFrame(state.previewTime);
    notify(row.dataset.maskDirty === 'true' ? 'Selection created, but newer corrections are pending. Rebuild to apply them.' : 'Selection ready. Check its edges, preview the moment, then save.', 'success');
  } catch (error) { updateEffectStatus(row, error.message); }
}

function snapCameraToEffect(effect) {
  const region = (state.project?.analysis?.result?.regions || []).find((item) => item.id === effect.region_id);
  const box = effect.selection_box;
  if (!region && !box) return;
  const focusX = box ? Number(box.x) + Number(box.width) / 2 : Number(region?.anchor_x ?? 0.5);
  const focusY = box ? Number(box.y) + Number(box.height) / 2 : Number(region?.anchor_y ?? 0.5);
  const boxZoom = box ? Math.max(1.2, Math.min(4.5, Math.min(0.68 / Number(box.width), 0.68 / Number(box.height)))) : null;
  const rows = [...document.querySelectorAll('.beat-row')];
  const row = rows.find((candidate) => {
    const beat = readBeatRow(candidate);
    return beat.start_seconds <= effect.start_seconds && beat.end_seconds > effect.start_seconds;
  });
  if (!row) return;
  $('[data-field="x"]', row).value = focusX.toFixed(2);
  $('[data-field="y"]', row).value = focusY.toFixed(2);
  $('[data-field="zoom"]', row).value = Number(boxZoom || region?.recommended_zoom_vertical || region?.safe_zoom_vertical || 1.8).toFixed(2);
  $('[data-field="focus_label"]', row).value = region?.label || effect.object_label || 'Selected object';
  $('[data-field="edit_instruction"]', row).value = 'detail_cut';
  if ($('[data-field="transition"]', row)) $('[data-field="transition"]', row).value = 'hard_cut';
  row.dataset.transition = 'hard_cut';
  updateFocalMapPins();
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
  updateCameraEffectBadges();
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

  if (state.activeEffectRow?.isConnected) {
    [['positivePoints', 'positive'], ['negativePoints', 'negative']].forEach(([datasetKey, kind]) => {
      JSON.parse(state.activeEffectRow.dataset[datasetKey] || '[]').forEach((point) => {
        const marker = document.createElement('div');
        marker.className = `mask-prompt-point ${kind}`;
        marker.style.left = `${Number(point.x) * 100}%`; marker.style.top = `${Number(point.y) * 100}%`;
        marker.textContent = kind === 'positive' ? '+' : '−';
        container.append(marker);
      });
    });
  }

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

    if (state.maskEditMode && state.activeEffectRow?.isConnected) {
      const image = $('img', mapWrapper);
      const imageRect = image?.getBoundingClientRect();
      const sourceAspect = image?.naturalWidth / image?.naturalHeight;
      const displayedWidth = imageRect && sourceAspect ? Math.min(imageRect.width, imageRect.height * sourceAspect) : rect.width;
      const displayedHeight = imageRect && sourceAspect ? Math.min(imageRect.height, imageRect.width / sourceAspect) : rect.height;
      const displayedLeft = imageRect ? imageRect.left + (imageRect.width - displayedWidth) / 2 : rect.left;
      const displayedTop = imageRect ? imageRect.top + (imageRect.height - displayedHeight) / 2 : rect.top;
      const pointX = (e.clientX - displayedLeft) / displayedWidth;
      const pointY = (e.clientY - displayedTop) / displayedHeight;
      if (pointX < 0 || pointX > 1 || pointY < 0 || pointY > 1) return;
      const key = state.maskEditMode === 'positive' ? 'positivePoints' : 'negativePoints';
      const points = JSON.parse(state.activeEffectRow.dataset[key] || '[]');
      points.push({ x: Number(pointX.toFixed(4)), y: Number(pointY.toFixed(4)) });
      state.activeEffectRow.dataset[key] = JSON.stringify(points.slice(-30));
      markEffectSelectionDirty(state.activeEffectRow);
      updateFocalMapPins();
      return;
    }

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
  if (!captionLayout) return null;
  const useEditedCues = drafts.dirty.has('captions') || !state.project?.captions?.words?.length;
  const words = useEditedCues ? [] : state.project.captions.words;
  const cues = useEditedCues ? parseSrt($('#srt-editor')?.value || state.project?.captions_srt_content || '') : [];
  const size = $('#caption-size')?.value || 'medium';
  const safeZone = state.project?.presentation?.captions?.safe_zone;
  const regions = state.project?.analysis?.result?.regions || [];
  const identity = { artist: state.project?.artist || '', title: state.project?.artwork_title || '', labels: regions.map((region) => region?.label).filter(Boolean) };
  const key = JSON.stringify({ words, cues, size, isVertical, safeZone, identity });
  if (state.captionLayoutCache?.key !== key) {
    const timeline = captionLayout.buildCaptionTimeline({ words, cues, width: isVertical ? 1080 : 1920, height: isVertical ? 1920 : 1080, size, safeZone });
    state.captionLayoutCache = { key, timeline, emphasis: captionLayout.phraseEmphasis(timeline, captionLayout.emphasisTerms(identity)) };
  }
  const phrase = captionLayout.captionAt(state.captionLayoutCache.timeline, timeSec);
  if (!phrase) return null;
  const index = state.captionLayoutCache.timeline.findIndex((item) => item.start === phrase.start && item.end === phrase.end);
  return { ...phrase, words: phrase.words.map((word) => word.word), emphasisIndex: state.captionLayoutCache.emphasis[index] ?? -1 };
}

/** Kinetic captions emphasise key words unless the Shorts preset turned emphasis off. Mirrors server.ts. */
function captionEmphasisOn(style) {
  const shorts = state.project?.presentation?.shorts;
  return style === 'kinetic' && !(shorts?.enabled && shorts?.captions?.emphasis === false);
}

function drawPreviewHeadline(ctx, canvas, timeSec, isVertical) {
  const headline = state.project?.shorts_preview?.headline;
  const visible = captionLayout?.headlineAt(headline, timeSec);
  if (!visible) return;
  const baseWidth = isVertical ? 1080 : 1920, scale = canvas.width / baseWidth;
  const layout = captionLayout.headlineLayout(headline.text, baseWidth, isVertical ? 1920 : 1080, $('#caption-size')?.value || 'medium', state.project?.presentation?.captions?.safe_zone, undefined, headline.kicker);
  const fontSize = layout.fontSize * scale, top = layout.top * scale, centerX = canvas.width / 2;
  ctx.save();
  ctx.globalAlpha = visible.opacity;
  ctx.translate(centerX, top); ctx.scale(visible.scale, visible.scale); ctx.translate(-centerX, -top);
  ctx.font = `700 ${fontSize}px "Segoe UI", sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = 4 * scale; ctx.shadowOffsetY = 2 * scale;
  layout.lines.forEach((line, index) => {
    const y = top + index * layout.lineHeight * scale;
    ctx.strokeStyle = 'rgba(0,0,0,.92)'; ctx.lineWidth = 5.4 * 2 * scale; ctx.strokeText(line.text, centerX, y);
    ctx.fillStyle = '#ffffff'; ctx.fillText(line.text, centerX, y);
  });
  if (layout.kicker) {
    // The series badge: same fade as the headline, accent colour, no pop (as burned by the export).
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = `700 ${layout.kicker.fontSize * scale}px "Segoe UI", sans-serif`;
    if ('letterSpacing' in ctx) ctx.letterSpacing = `${layout.kicker.spacing * scale}px`;
    ctx.strokeStyle = 'rgba(0,0,0,.92)'; ctx.lineWidth = 5.4 * scale; ctx.strokeText(layout.kicker.text, centerX, layout.kicker.top * scale);
    ctx.fillStyle = captionLayout.KICKER_STYLE.color; ctx.fillText(layout.kicker.text, centerX, layout.kicker.top * scale);
  }
  ctx.restore();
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

/**
 * The framing the export actually shows for this pose; mirrors _reachable_pose and
 * _centre_bounds in camera_renderer.py. frame = [sourceW, sourceH, frameW, frameH].
 * Interpolating only between reachable poses keeps each move going one way, instead
 * of first drifting towards an edge while the zoom changes.
 */
function reachableCameraPose(pose, frame) {
  if (!frame || pose.zoom < 1 - 1e-9) return pose;
  const [sourceW, sourceH, width, height] = frame;
  const baseW = sourceW / sourceH >= width / height ? sourceH * (width / height) : sourceW;
  const baseH = sourceW / sourceH >= width / height ? sourceH : sourceW / (width / height);
  const sx = baseW / pose.zoom / width, sy = baseH / pose.zoom / height;
  const fit = Math.min(1, (sourceW - 1) / ((width - 1) * sx), (sourceH - 1) / ((height - 1) * sy));
  const halfW = (width - 1) * sx * fit / 2, halfH = (height - 1) * sy * fit / 2;
  return {
    x: cameraClamp(pose.x, halfW / sourceW, (sourceW - 1 - halfW) / sourceW),
    y: cameraClamp(pose.y, halfH / sourceH, (sourceH - 1 - halfH) / sourceH),
    zoom: pose.zoom,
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
function continuousCameraSpans(beats, fps) {
  const joinable = new Set(['slow_push', 'micro_push', 'slow_pullback', 'pull_back', 'zoom_out']);
  const spans = [];
  beats.forEach((beat, index) => {
    const prior = spans.at(-1);
    const mode = String(beat.edit_instruction || 'smooth_focus').toLowerCase();
    // A whole-painting shot is never absorbed into the shot before it (same rule as the renderer).
    if (prior && mode === String(prior.beat.edit_instruction || 'smooth_focus').toLowerCase() && joinable.has(mode)
      && (prior.beat.framing ?? null) === (beat.framing ?? null)
      && beat.transition !== 'hard_cut' && Math.abs(Number(prior.beat.end_seconds || 0) - Number(beat.start_seconds || 0)) <= .5 / fps) {
      const a = safeCameraPose(prior.beat), b = safeCameraPose(beat);
      if (['x', 'y', 'zoom'].every((key) => Math.abs(a[key] - b[key]) <= 1e-9)) {
        prior.beat.end_seconds = beat.end_seconds; prior.lastIndex = index; return;
      }
    }
    spans.push({ index, lastIndex: index, beat: { ...beat } });
  });
  return spans;
}

/** Zoom at which the whole image fits the frame; mirrors contain_zoom in camera_renderer.py. */
function containCameraZoom(imageWidth, imageHeight, frameWidth, frameHeight) {
  if (!(imageWidth > 0 && imageHeight > 0 && frameWidth > 0 && frameHeight > 0)) return 1;
  const target = frameWidth / frameHeight, source = imageWidth / imageHeight;
  return Math.min(1, target / source, source / target);
}

function renderedCameraPoseAt(beats, timeSec, duration, fps = 60, wholeZoom = 1, frameGeometry = null) {
  const frameCount = Math.max(2, Math.round(Math.max(0.1, duration) * fps));
  const frame = Math.max(0, Math.min(frameCount - 1, Math.floor(Math.max(0, timeSec) * fps)));
  let previous = { x: 0.5, y: 0.5, zoom: 1 };
  let activeIndex = 0;

  for (const { index, lastIndex, beat } of continuousCameraSpans(beats, fps)) {
    const start = Math.max(0, Math.min(frameCount - 1, Math.round(Number(beat.start_seconds || 0) * fps)));
    const end = Math.max(start + 1, Math.min(frameCount, Math.round(Number(beat.end_seconds || duration) * fps)));
    let target = safeCameraPose(beat);
    let startPose = { ...previous };
    const direction = index % 2 ? -1 : 1;
    let curveControl = null;
    let mode = String(beat.edit_instruction || 'smooth_focus').toLowerCase();
    const legacyDetailCut = mode.includes('detail_cut');
    const legacyCut = mode.includes('cut');
    const isCut = beat.transition === 'hard_cut' || legacyCut;
    if (legacyCut) mode = legacyDetailCut ? 'slow_push' : 'ambient_drift';
    const localStart = index === 0 || isCut;
    // Mirrors build_camera_path: the opening starts on its own framing too.
    if (localStart) startPose = { ...target };
    const pathOrigin = safeCameraPose({ x: beat.path_from_x ?? target.x, y: beat.path_from_y ?? target.y, zoom: beat.path_from_zoom ?? target.zoom });
    const distinctOrigin = Math.abs(pathOrigin.x - target.x) + Math.abs(pathOrigin.y - target.y) > .025;
    if (localStart && ['guided_pan', 'action_track'].includes(mode) && distinctOrigin) startPose = pathOrigin;
    let endPose = safeCameraPose(target);

    if (beat.framing === 'whole' && wholeZoom < 1 - 1e-6) {
      endPose = { x: .5, y: .5, zoom: wholeZoom };
      if (localStart) startPose = { x: .5, y: .5, zoom: Math.min(5, wholeZoom * 1.08) };
      else if (Math.abs(startPose.zoom - wholeZoom) < .01 && Math.abs(startPose.x - .5) + Math.abs(startPose.y - .5) < .01) endPose = { x: .5, y: .5, zoom: wholeZoom * 1.035 };
      curveControl = null;
    } else if (mode.includes('hook_reveal')) {
      const fallbackHookZoom = Math.min(5, Math.max(1.35, target.zoom * 1.16));
      startPose = safeCameraPose({
        x: beat.hook_x ?? target.x,
        y: beat.hook_y ?? target.y,
        zoom: beat.hook_zoom ?? fallbackHookZoom,
      });
      endPose = safeCameraPose({ ...target, zoom: target.zoom * 0.995 });
    } else if (legacyCut && !legacyDetailCut) {
      endPose = safeCameraPose({ x: target.x + direction * .008 / Math.max(1, target.zoom), y: target.y - direction * .005 / Math.max(1, target.zoom), zoom: target.zoom * 1.004 });
    } else if (mode.includes('slow_pullback') || mode.includes('pull_back') || mode.includes('zoom_out')) {
      if (localStart) {
        startPose = safeCameraPose({
          x: target.x + direction * 0.012 / Math.max(1, target.zoom),
          y: target.y - direction * 0.008 / Math.max(1, target.zoom),
          zoom: target.zoom * 1.14,
        });
      }
      endPose = safeCameraPose({ ...target, zoom: target.zoom * 0.995 });
    } else if (mode.includes('slow_push')) {
      if (localStart) startPose = safeCameraPose({ ...target, zoom: target.zoom * (legacyDetailCut ? .955 : .90) });
      endPose = safeCameraPose({ ...target, zoom: target.zoom * (legacyDetailCut ? 1.018 : 1.012) });
    } else if (mode.includes('micro_push')) {
      if (localStart) startPose = safeCameraPose({ ...target, zoom: target.zoom * 0.975 });
      endPose = safeCameraPose({ ...target, zoom: target.zoom * 1.006 });
    } else if (mode.includes('ambient_drift') || mode.includes('drift') || mode.includes('hold')) {
      const driftX = 0.018 / Math.max(1, target.zoom);
      const driftY = 0.012 / Math.max(1, target.zoom);
      if (localStart) {
        startPose = safeCameraPose({
          x: target.x - direction * driftX,
          y: target.y + direction * driftY,
          zoom: target.zoom * 0.998,
        });
      }
      curveControl = safeCameraPose({
        x: target.x - direction * driftX * 0.35,
        y: target.y - direction * driftY * 1.35,
        zoom: target.zoom,
      });
      endPose = safeCameraPose({
        x: target.x + direction * driftX,
        y: target.y - direction * driftY,
        zoom: target.zoom * 1.002,
      });
    } else if (mode.includes('action_track')) {
      curveControl = safeCameraPose({
        x: (startPose.x + target.x) / 2,
        y: (startPose.y + target.y) / 2,
        zoom: target.zoom * 1.015,
      });
      endPose = safeCameraPose({ ...target, zoom: target.zoom * 1.005 });
    } else if (mode.includes('guided_pan') || mode.includes('pan')) {
      const distance = Math.abs(startPose.x - target.x) + Math.abs(startPose.y - target.y);
      if (distance < .03) {
        curveControl = safeCameraPose({ x: target.x - direction * .13 / Math.max(1, target.zoom), y: target.y + direction * .025 / Math.max(1, target.zoom), zoom: target.zoom * .985 });
      } else {
        curveControl = safeCameraPose({ x: (startPose.x + target.x) / 2, y: (startPose.y + target.y) / 2, zoom: Math.min(startPose.zoom, target.zoom) * .985 });
      }
      endPose = safeCameraPose({ ...target, zoom: target.zoom * 1.002 });
    } else {
      const distance = Math.abs(startPose.x - target.x) + Math.abs(startPose.y - target.y);
      if (localStart && distance < 0.015 && Math.abs(startPose.zoom - target.zoom) < 0.025) {
        startPose = safeCameraPose({
          x: target.x - direction * 0.032 / Math.max(1, target.zoom),
          y: target.y - direction * 0.018 / Math.max(1, target.zoom),
          zoom: target.zoom * 0.965,
        });
      }
      endPose = safeCameraPose({
        x: target.x + direction * 0.004 / Math.max(1, target.zoom),
        y: target.y - direction * 0.003 / Math.max(1, target.zoom),
        zoom: target.zoom * 1.004,
      });
    }

    startPose = reachableCameraPose(startPose, frameGeometry);
    endPose = reachableCameraPose(endPose, frameGeometry);
    if (curveControl) curveControl = reachableCameraPose(curveControl, frameGeometry);
    const beatFrames = Math.max(1, end - start);

    if (frame >= start && frame < end) {
      activeIndex = index;
      while (activeIndex < lastIndex && frame >= Math.round(Number(beats[activeIndex + 1].start_seconds || 0) * fps)) activeIndex++;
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
    activeIndex = lastIndex;
  }
  return { ...previous, activeIndex };
}

function previewEffects() {
  const list = $('#effect-list');
  return list ? [...list.querySelectorAll('.effect-row')].map(readEffectRow) : (state.project?.package?.visual_effects || []);
}

function effectOutputMask(alphaMask, effect, width, height, crop) {
  const sigma = Math.max(0, Number(effect.edge_feather ?? 4)) * Math.min(width, height) / 1080;
  const padding = sigma > 0 ? Math.ceil(sigma * 4) + 2 : 0;
  state.effectFrameBuffers ||= new Map();
  const key = `${effect.mask_url}:${width}:${height}`;
  let buffers = state.effectFrameBuffers.get(key);
  if (!buffers) {
    buffers = { padded: document.createElement('canvas'), output: document.createElement('canvas') };
    if (state.effectFrameBuffers.size >= 8) state.effectFrameBuffers.delete(state.effectFrameBuffers.keys().next().value);
    state.effectFrameBuffers.set(key, buffers);
  }
  const padded = buffers.padded, output = buffers.output;
  if (padded.width !== width + padding * 2 || padded.height !== height + padding * 2) { padded.width = width + padding * 2; padded.height = height + padding * 2; }
  if (output.width !== width || output.height !== height) { output.width = width; output.height = height; }
  const paddedCtx = padded.getContext('2d');
  paddedCtx.clearRect(0, 0, padded.width, padded.height);
  paddedCtx.drawImage(alphaMask, crop.srcX, crop.srcY, crop.srcW, crop.srcH, padding, padding, width, height);
  // Extend the visible mask edges before blurring, matching BORDER_REPLICATE in export.
  if (padding) {
    paddedCtx.drawImage(padded, padding, padding, 1, height, 0, padding, padding, height);
    paddedCtx.drawImage(padded, padding + width - 1, padding, 1, height, padding + width, padding, padding, height);
    paddedCtx.drawImage(padded, 0, padding, padded.width, 1, 0, 0, padded.width, padding);
    paddedCtx.drawImage(padded, 0, padding + height - 1, padded.width, 1, 0, padding + height, padded.width, padding);
  }
  const outputCtx = output.getContext('2d', { willReadFrequently: true });
  outputCtx.clearRect(0, 0, width, height);
  outputCtx.filter = sigma > 0 ? `blur(${sigma}px)` : 'none';
  outputCtx.drawImage(padded, -padding, -padding);
  outputCtx.filter = 'none';
  return outputCtx.getImageData(0, 0, width, height).data;
}

function paintSelectiveColor(ctx, canvas, crop, layers) {
  if (!visualEffects || !layers.length) return;
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const prepared = layers.map((layer) => ({ ...layer, mask: effectOutputMask(layer.alphaMask, layer.effect, canvas.width, canvas.height, crop) }));
  visualEffects.compositeEffectPixels(pixels.data, prepared);
  ctx.putImageData(pixels, 0, 0);
}

/** Indicators and split screens, drawn from the same timing and geometry as
 * engine/art_engine/visual_layers.py. `view` maps source pixels to the canvas:
 * canvas = (source - left) * scale. Saved layers are drawn only while current. */
function drawVisualLayersPreview(ctx, canvas, img, view, timeSec) {
  const project = state.project, saved = project?.visual_layers, settings = project?.presentation?.visual || {};
  if (!visualLayers || !saved || !project.visual_layers_current) return;
  const layers = { indicators: settings.indicators === 'auto' ? saved.indicators : [], splits: settings.split_screen === 'auto' ? saved.splits : [],
    timers: settings.indicators === 'auto' ? saved.timers || [] : [] };
  const { split, indicators, timers } = visualLayers.activeLayers(layers, timeSec);
  const regions = new Map((project.analysis?.result?.regions || []).map((region) => [region.id, region]));
  const W = canvas.width, H = canvas.height, style = visualLayers.INDICATOR_STYLE;
  const toCanvas = (x, y) => [(x * img.naturalWidth - view.left) * view.scale, (y * img.naturalHeight - view.top) * view.scale];
  ctx.save();
  if (split) {
    const state2 = visualLayers.splitState(split, timeSec), panelH = Math.floor(H / 2), shift = Math.round(state2.offset * W);
    const panelAspect = W / panelH, imgAspect = img.naturalWidth / img.naturalHeight;
    const [baseW, baseH] = imgAspect >= panelAspect ? [img.naturalHeight * panelAspect, img.naturalHeight] : [img.naturalWidth, img.naturalWidth / panelAspect];
    for (const [name, top, dx] of [['top', 0, -shift], ['bottom', panelH, shift]]) {
      const pose = split[name], zoom = Math.max(1, Number(pose.zoom) * state2.push), srcW = baseW / zoom, srcH = baseH / zoom;
      const srcX = Math.max(0, Math.min(img.naturalWidth - srcW, pose.x * img.naturalWidth - srcW / 2));
      const srcY = Math.max(0, Math.min(img.naturalHeight - srcH, pose.y * img.naturalHeight - srcH / 2));
      ctx.save(); ctx.beginPath(); ctx.rect(0, top, W, panelH); ctx.clip();
      ctx.drawImage(img, srcX, srcY, srcW, srcH, dx, top, W, panelH); ctx.restore();
    }
    ctx.globalAlpha = 1 - state2.offset; ctx.fillStyle = style.color;
    const line = Math.max(1, Math.round(visualLayers.SPLIT_TIMING.lineRatio * W)); ctx.fillRect(0, panelH - line / 2, W, line);
    ctx.restore(); return;
  }
  for (const item of timers) {
    // The "Spot it" search timer: a track and an accent bar that drains until the answer.
    const timer = visualLayers.timerState(item, timeSec), bar = visualLayers.timerGeometry(W, H, Number(item.top));
    ctx.lineCap = 'round'; ctx.lineWidth = bar.thickness;
    ctx.globalAlpha = visualLayers.TIMER_STYLE.trackAlpha * timer.alpha; ctx.strokeStyle = 'rgb(12,12,14)';
    ctx.beginPath(); ctx.moveTo(bar.x0, bar.y); ctx.lineTo(bar.x1, bar.y); ctx.stroke();
    const filled = bar.x0 + (bar.x1 - bar.x0) * timer.remaining;
    if (filled > bar.x0 + .5) { ctx.globalAlpha = timer.alpha; ctx.strokeStyle = style.color; ctx.beginPath(); ctx.moveTo(bar.x0, bar.y); ctx.lineTo(filled, bar.y); ctx.stroke(); }
  }
  // The lantern (mirrors VisualLayerPainter._dim): darken outside the first lit indicator's ring.
  const lit = settings.dim === 'auto' ? indicators.find((item) => visualLayers.DIM_STYLE.kinds.includes(item.kind) && regions.get(item.region_id)) : null;
  const litEnvelope = lit && visualLayers.indicatorEnvelope(lit, timeSec);
  if (litEnvelope) {
    const region = regions.get(lit.region_id), dim = visualLayers.DIM_STYLE;
    const [x0, y0] = toCanvas(region.x, region.y), [x1, y1] = toCanvas(region.x + region.width, region.y + region.height);
    const ring = visualLayers.ringGeometry({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, W);
    ctx.save();
    ctx.translate(ring.cx, ring.cy); ctx.scale(Math.max(1e-6, ring.rx), Math.max(1e-6, ring.ry));
    const gradient = ctx.createRadialGradient(0, 0, 1, 0, 0, 1 + dim.feather);
    for (let k = 0; k <= 8; k++) gradient.addColorStop(k / 8, `rgba(0,0,0,${dim.strength * litEnvelope.alpha * visualLayers.dimAmount(1 + dim.feather * k / 8)})`);
    ctx.fillStyle = gradient;
    ctx.fillRect(-ring.cx / ring.rx, -ring.cy / ring.ry, W / ring.rx, H / ring.ry);
    ctx.restore();
  }
  for (const item of indicators) {
    const region = regions.get(item.region_id), envelope = visualLayers.indicatorEnvelope(item, timeSec);
    if (!region || !envelope) continue;
    const [x0, y0] = toCanvas(region.x, region.y), [x1, y1] = toCanvas(region.x + region.width, region.y + region.height);
    const rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    ctx.globalAlpha = envelope.alpha; ctx.strokeStyle = style.color; ctx.lineCap = 'round';
    if (item.kind === 'ring') {
      const ring = visualLayers.ringGeometry(rect, W), arc = visualLayers.ringArc(envelope.draw);
      ctx.lineWidth = ring.thickness; ctx.beginPath();
      ctx.ellipse(ring.cx, ring.cy, ring.rx, ring.ry, 0, arc.startDegrees * Math.PI / 180, arc.endDegrees * Math.PI / 180); ctx.stroke();
    } else if (item.kind === 'trace') {
      const points = visualLayers.polylinePrefix((item.contour || []).map(([x, y]) => toCanvas(x, y)), envelope.draw);
      if (points.length > 1) { ctx.lineWidth = Math.max(2, Math.round(style.lineRatio * W)); ctx.beginPath(); ctx.moveTo(...points[0]); for (const point of points.slice(1)) ctx.lineTo(...point); ctx.stroke(); }
    } else if (item.kind === 'label') {
      const size = visualLayers.labelFontSize(W); ctx.font = `600 ${size}px "Segoe UI", sans-serif`;
      const box = visualLayers.labelBox(rect, item.placement, ctx.measureText(item.text).width, size, W), bar = Math.max(2, Math.round(style.lineRatio * W));
      ctx.fillStyle = 'rgba(12,12,14,.62)'; ctx.beginPath(); ctx.roundRect(box.x, box.y, box.w, box.h, box.h * .28); ctx.fill();
      ctx.fillStyle = style.color; ctx.fillRect(box.x, box.y + box.h * .22, bar, box.h * .56);
      ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(item.text, box.x + size * .45 + bar * .5, box.y + box.h / 2);
    } else if (item.kind === 'loupe') {
      const sides = project.presentation?.captions?.safe_zone?.preset && project.presentation.captions.safe_zone.preset !== 'legacy'
        ? (captionLayout?.captionSafeZone(project.presentation.captions.safe_zone).sides ?? .08) : .08;
      const loupe = visualLayers.loupeGeometry(item.placement, W, H, sides), r = Number(item.source_radius) * img.naturalWidth;
      const cxSrc = (region.x + region.width / 2) * img.naturalWidth, cySrc = (region.y + region.height / 2) * img.naturalHeight;
      ctx.save(); ctx.beginPath(); ctx.arc(loupe.cx, loupe.cy, loupe.r, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(img, cxSrc - r, cySrc - r, r * 2, r * 2, loupe.cx - loupe.r, loupe.cy - loupe.r, loupe.r * 2, loupe.r * 2); ctx.restore();
      ctx.lineWidth = loupe.border; ctx.beginPath(); ctx.arc(loupe.cx, loupe.cy, loupe.r, 0, Math.PI * 2); ctx.stroke();
    }
  }
  ctx.restore();
}

function applySpotlightPreview(ctx, canvas, img, crop, timeSec) {
  if (!visualEffects) return;
  const layers = [];
  for (const effect of previewEffects()) {
    const strength = visualEffects.effectStrength(effect, timeSec);
    if (!effect.mask_url || strength <= 0) continue;
    const mask = loadEffectMask(effect.mask_url, () => drawCanvasPreviewFrame(state.previewTime));
    const alphaMask = alphaMaskFor(effect.mask_url, mask);
    if (alphaMask) layers.push({ effect, alphaMask, strength });
  }
  paintSelectiveColor(ctx, canvas, crop, layers);
}

/** The image of another painting of the reel, or null while it loads (the preview redraws when it arrives). */
function reelPreviewImage(paintingId) {
  const painting = (state.project?.reel?.paintings || []).find((item) => item.id === paintingId);
  if (!painting?.image_url) return null;
  let image = state.reelImages.get(painting.image_url);
  if (!image) {
    image = new Image();
    image.onload = () => drawCanvasPreviewFrame(state.previewTime);
    image.src = painting.image_url;
    state.reelImages.set(painting.image_url, image);
  }
  return image.complete && image.naturalWidth ? image : null;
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
      if (state.previewImage === loadingImage) { drawCanvasPreviewFrame(state.previewTime); renderAllEffectPreviews(); }
    };
    loadingImage.src = imageUrl;
    return;
  }
  let img = state.previewImage;
  if (!img.complete || !img.naturalWidth) return;

    const isVertical = state.project.format === 'vertical';
    canvas.width = isVertical ? 540 : 960;
    canvas.height = isVertical ? 960 : 540;

    const totalDuration = getCameraTimelineDuration();

    const rows = [...document.querySelectorAll('.beat-row')];
    let beats = rows.map((row) => readBeatRow(row, totalDuration));

    if (beats.length === 0) {
      beats = [{ start_seconds: 0, end_seconds: totalDuration, focus_label: 'Overall Painting', x: 0.5, y: 0.5, zoom: 1.8, edit_instruction: 'zoom_in' }];
    }
    // With beat-aware music the export moves hard cuts onto the beat; show the same cuts.
    if (beatSync && state.project.music_beats && $('#use-music')?.checked !== false) beats = beatSync.snapCutsToBeats(beats, state.project.music_beats, state.project.captions?.words || []).beats;

    const previewFps = $('#render-profile')?.value === 'preview' ? 30 : Number($('#render-fps')?.value || 60);
    // A reel shows one painting per segment, each with its own camera in its own time.
    let poseBeats = beats, poseTime = timeSec || 0, poseDuration = totalDuration, beatOffset = 0;
    if (reelSegmentsModule?.isReelPlan(beats)) {
      const segment = reelSegmentsModule.reelSegmentAt(reelSegmentsModule.reelSegments(beats, totalDuration, previewFps), poseTime);
      if (segment) {
        const shown = segment.painting_id === reelSegmentsModule.REEL_MAIN_PAINTING ? img : reelPreviewImage(segment.painting_id);
        if (!shown) return;
        img = shown; poseBeats = segment.beats; poseTime = Math.max(0, Math.min(segment.duration, poseTime - segment.start)); poseDuration = segment.duration; beatOffset = segment.first_beat;
      }
    }
    const wholeZoom = poseBeats.some((beat) => beat.framing === 'whole') ? containCameraZoom(img.naturalWidth, img.naturalHeight, canvas.width, canvas.height) : 1;
    const cameraPose = renderedCameraPoseAt(poseBeats, poseTime, poseDuration, previewFps, wholeZoom,
      [img.naturalWidth, img.naturalHeight, canvas.width, canvas.height]);
    const i = cameraPose.activeIndex + beatOffset;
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

    if (z < 1 - 1e-9) {
      // Whole-painting framing: a blurred, darkened copy of the same image as
      // backdrop, then the entire painting, as in camera_renderer.py.
      const backdropMode = state.project?.presentation?.shorts?.whole_painting?.backdrop || 'blurred';
      if (backdropMode === 'matte') { ctx.fillStyle = 'rgb(17,18,20)'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
      else {
        ctx.filter = `blur(${Math.round(canvas.width * .035)}px) brightness(.5)`;
        ctx.drawImage(img, (img.naturalWidth - baseSrcW) / 2, (img.naturalHeight - baseSrcH) / 2, baseSrcW, baseSrcH, 0, 0, canvas.width, canvas.height);
        ctx.filter = 'none';
      }
      const visibleW = baseSrcW / z, visibleH = baseSrcH / z, scale = canvas.width / visibleW;
      const axis = (center, size, visible) => visible >= size ? (size - visible) / 2 : Math.max(0, Math.min(size - visible, center * size - visible / 2));
      const left = axis(cx, img.naturalWidth, visibleW), top = axis(cy, img.naturalHeight, visibleH);
      ctx.drawImage(img, -left * scale, -top * scale, img.naturalWidth * scale, img.naturalHeight * scale);
      drawVisualLayersPreview(ctx, canvas, img, { left, top, scale }, timeSec);
    } else {
      // Apply camera zoom (z >= 1.0)
      const safeZ = Math.max(1, z);
      const srcW = baseSrcW / safeZ;
      const srcH = baseSrcH / safeZ;

      // Center on focal position (cx, cy) and clamp strictly inside image boundaries
      const srcX = Math.max(0, Math.min(img.naturalWidth - srcW, cx * img.naturalWidth - srcW / 2));
      const srcY = Math.max(0, Math.min(img.naturalHeight - srcH, cy * img.naturalHeight - srcH / 2));

      // Anamorphic view (app/static/anamorphic.js, mirrored by camera_renderer.py): the
      // painting compressed about the beat's target, on a plain wall, without layers.
      const turned = anamorphicView && poseBeats === beats ? anamorphicView.anamorphicAt(poseBeats, poseTime) : null;
      if (turned) {
        const camera = anamorphicView.anamorphicCamera(turned, [(srcX + srcW / 2) / img.naturalWidth, (srcY + srcH / 2) / img.naturalHeight], safeZ);
        const viewW = baseSrcW / camera.zoom, viewH = baseSrcH / camera.zoom;
        const viewX = camera.x * img.naturalWidth - viewW / 2, viewY = camera.y * img.naturalHeight - viewH / 2;
        const [r, g, b] = anamorphicView.ANAMORPHIC.wall, k = canvas.width / viewW;
        const px = turned.pivot[0] * img.naturalWidth, py = turned.pivot[1] * img.naturalHeight, theta = turned.angle_deg * Math.PI / 180;
        ctx.fillStyle = `rgb(${r},${g},${b})`; ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.save();
        ctx.scale(k, k); ctx.translate(-viewX, -viewY);
        ctx.translate(px, py); ctx.rotate(theta); ctx.scale(turned.scale, 1); ctx.rotate(-theta); ctx.translate(-px, -py);
        ctx.drawImage(img, 0, 0);
        ctx.restore();
      } else {
        ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, canvas.width, canvas.height);
        applySpotlightPreview(ctx, canvas, img, { srcX, srcY, srcW, srcH }, timeSec);
        drawVisualLayersPreview(ctx, canvas, img, { left: srcX, top: srcY, scale: canvas.width / srcW }, timeSec);
      }
    }

    // Draw active beat badge
    const activeBeat = beats[i] || beats[0] || { focus_label: 'Overall Painting' };
    ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
    ctx.fillRect(20, 20, 260, 42);
    ctx.fillStyle = '#4ade80';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText(`BEAT ${i + 1}/${beats.length}: ${String(activeBeat.focus_label || 'Focus').toUpperCase()}`, 32, 46);

    // Draw active subtitle overlay if available
    if ($('#burn-captions')?.checked) {
      const phrase = previewCaptionAt(timeSec, isVertical);
      if (phrase?.words.length) {
        ctx.save();
        let capPos = $('#caption-position')?.value || 'adaptive';
        if (capPos === 'adaptive') capPos = beats.some((beat) => Math.max(0, Math.min(phrase.end, Number(beat.end_seconds)) - Math.max(phrase.start, Number(beat.start_seconds))) >= .12 && Number(beat.y ?? .5) >= .62) ? 'top' : 'bottom';
        const headline = state.project?.shorts_preview?.headline;
        if (headline && capPos === 'top' && phrase.start < headline.end) capPos = 'bottom';
        const safeZone = state.project?.presentation?.captions?.safe_zone;
        const metrics = captionLayout.captionMetrics(canvas.width, canvas.height, $('#caption-size')?.value || 'medium', safeZone);
        const scale = canvas.width / (isVertical ? 1080 : 1920);
        let fontSize = phrase.fontSize * scale;
        ctx.font = `700 ${fontSize}px "Segoe UI", sans-serif`;
        const measured = Math.max(...phrase.lines.map((line) => ctx.measureText(line.text).width));
        if (measured > metrics.maxWidth) fontSize *= metrics.maxWidth / measured;
        ctx.font = `700 ${fontSize}px "Segoe UI", sans-serif`;
        const lines = phrase.lines.map((line) => phrase.words.slice(line.startWord, line.endWord));
        const lineHeight = fontSize * 1.22;
        const textHeight = lineHeight * lines.length;
        const capStyle = $('#caption-style')?.value || 'cinematic';
        const paddingX = 12 * metrics.scale;
        const paddingY = 8 * metrics.scale;
        const blockWidth = Math.max(...lines.map((line) => ctx.measureText(line.join(' ')).width)) + paddingX * 2;
        const blockHeight = textHeight + paddingY * 2;
        const blockY = capPos === 'top' ? metrics.topMargin - paddingY : capPos === 'middle' ? (canvas.height - blockHeight) / 2 : canvas.height - metrics.bottomMargin - blockHeight + paddingY;
        ctx.globalAlpha = Math.max(0, Math.min(1, (timeSec - phrase.start) / .07, (phrase.end - timeSec) / .07));
        const kinetic = capStyle === 'kinetic';
        const emphasised = captionEmphasisOn(capStyle) ? phrase.emphasisIndex : -1;
        if (kinetic) {
          // Scale around the subtitle's alignment point, as libass does.
          const popScale = captionLayout.kineticScale(timeSec - phrase.start);
          const anchorY = capPos === 'top' ? blockY : capPos === 'middle' ? blockY + blockHeight / 2 : blockY + blockHeight;
          ctx.translate(canvas.width / 2, anchorY); ctx.scale(popScale, popScale); ctx.translate(-canvas.width / 2, -anchorY);
        }
        if (capStyle === 'boxed') {
          ctx.fillStyle = 'rgba(0,0,0,.53)';
          ctx.fillRect((canvas.width - blockWidth) / 2, blockY, blockWidth, blockHeight);
        }
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0,0,0,.9)';
        ctx.lineWidth = (capStyle === 'minimal' ? 2.2 : kinetic ? 6 : 4.8) * metrics.scale * 2;
        const baseFont = ctx.font, emphasisFont = `700 ${fontSize * captionLayout.EMPHASIS_STYLE.scale}px "Segoe UI", sans-serif`;
        let globalWordIndex = 0;
        lines.forEach((line, lineIndex) => {
          const y = blockY + paddingY + (lineIndex + .5) * lineHeight;
          const widths = line.map((word, wordIndex) => {
            ctx.font = globalWordIndex + wordIndex === emphasised ? emphasisFont : baseFont;
            return ctx.measureText(word + (wordIndex < line.length - 1 ? ' ' : '')).width;
          });
          let x = (canvas.width - widths.reduce((sum, width) => sum + width, 0)) / 2;
          line.forEach((word, wordIndex) => {
            const emphasis = globalWordIndex === emphasised;
            ctx.font = emphasis ? emphasisFont : baseFont;
            if (capStyle !== 'boxed') ctx.strokeText(word, x, y);
            ctx.fillStyle = emphasis ? captionLayout.EMPHASIS_STYLE.color : !kinetic && globalWordIndex === phrase.activeIndex ? '#ffd75b' : '#ffffff';
            ctx.fillText(word, x, y);
            x += widths[wordIndex];
            globalWordIndex++;
          });
        });
        ctx.font = baseFont;
        const overlay = captionLayout.keywordEvents({ keywords: state.project?.presentation?.captions?.keywords || [],
          words: state.project?.captions?.words || [], duration: Number(state.project?.audio_duration || state.project?.requested_seconds || 60) })
          .find((event) => timeSec >= event.start && timeSec < event.end && !(headline && event.start < headline.end));
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (overlay) {
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.font = `700 ${Math.max(16 * metrics.scale, metrics.fontSize * .72)}px "Segoe UI", sans-serif`;
          const overlayY = capPos === 'top' ? canvas.height - metrics.bottomMargin * .55 : metrics.topMargin;
          ctx.lineWidth = 5 * metrics.scale; ctx.strokeStyle = 'rgba(0,0,0,.88)'; ctx.strokeText(overlay.text, canvas.width / 2, overlayY);
          ctx.fillStyle = '#ffd75b'; ctx.fillText(overlay.text, canvas.width / 2, overlayY);
        }
        ctx.restore();
      }
    }

    drawPreviewHeadline(ctx, canvas, timeSec || 0, isVertical);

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
  // A quote cited by several beats appears once, with every distinct source next to it.
  const unique = (items) => [...new Set((items || []).map((item) => String(item ?? '').trim()).filter(Boolean))];
  const sourcesByClaim = new Map();
  for (const entry of pkg.claim_sources || []) {
    const claim = String(entry?.claim ?? '').trim(), url = String(entry?.source_url ?? '').trim();
    if (!claim || !url) continue;
    sourcesByClaim.set(claim, [...new Set([...(sourcesByClaim.get(claim) || []), url])]);
  }
  const claimsUsed = unique([...(pkg.claims_used || []), ...sourcesByClaim.keys()]);
  const claimsToVerify = unique(pkg.claims_to_verify);
  const sourceLinks = (claim) => (sourcesByClaim.get(claim) || []).map((url, index, all) => ` <a class="source-link" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${all.length > 1 ? `Source ${index + 1}` : 'Source'}</a>`).join('');

  target.innerHTML = `
    <div class="package-grid">
      <article class="result-card">
        <h3>Timing recommendation</h3>
        <p><strong>${escapeHtml(pkg.recommended_seconds)} seconds.</strong> ${escapeHtml(pkg.duration_rationale || '')}</p>
        <p>${escapeHtml(pkg.word_count)} words generated. Actual final duration follows your voice-over.</p>
        <h3>Claims used <span class="count-badge">${claimsUsed.length}</span></h3>
        <ul class="claim-list">${claimsUsed.map((item) => `<li>${escapeHtml(item)}${sourceLinks(item)}</li>`).join('') || '<li>None listed.</li>'}</ul>
        <h3>Claims to verify <span class="count-badge">${claimsToVerify.length}</span></h3>
        <ul class="claim-list">${claimsToVerify.map((item) => `<li>${escapeHtml(item)}</li>`).join('') || '<li>None listed.</li>'}</ul>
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

    <article class="result-card script-review">
      <div class="card-heading">
        <h3>Review and approve the script</h3>
        <span id="target-duration-badge" class="tag">Target video: ${escapeHtml(project.requested_seconds || 60)}s</span>
      </div>
      <textarea id="script-editor" class="script-editor">${escapeHtml(pkg.script || '')}</textarea>

      <div id="script-pacing-bar" class="pacing-bar">
        <div>
          <strong>Script length:</strong> <span id="script-word-count">0</span> words
          (<span id="script-estimated-sec">0.0</span>s estimated spoken reading time)
        </div>
        <div id="script-pacing-status"></div>
      </div>

      ${pkg.source_review_required ? `<label class="checkbox quality-warning"><input id="claims-reviewed" type="checkbox" ${pkg.sources_reviewed ? 'checked' : ''} /> I reviewed the factual claims against the linked sources and approve them.</label>` : ''}
      <section class="publishing-panel" aria-labelledby="publishing-heading">
        <div class="publishing-header"><div><h4 id="publishing-heading">Title, description &amp; hashtags</h4><p class="hint">A specific hook, a clear story and relevant tags. Choose a title, then make the copy your own.</p></div><button type="button" id="regenerate-metadata">Suggest new publishing copy</button></div>
        <div id="title-options" class="title-options" aria-label="Title suggestions"></div>
        <div class="metadata-grid">
          <label class="wide">Video title<input id="meta-title" maxlength="90" value="${escapeHtml(pkg.metadata?.title || '')}" /><span id="title-count" class="hint"></span></label>
          <label class="wide">Video description<textarea id="meta-description" maxlength="1200" rows="5">${escapeHtml(pkg.metadata?.description || '')}</textarea><span id="description-count" class="hint"></span></label>
          <label class="wide">Hashtags (comma-separated)<input id="meta-hashtags" value="${escapeHtml((pkg.metadata?.hashtags || []).map((tag) => `#${tag.replace(/^#+/, '')}`).join(', '))}" /><span class="hint">Aim for 4–6 tags tied to the artist, artwork and subject.</span></label>
        </div>
        <details class="publishing-preview"><summary>Preview publishing copy</summary><strong id="publishing-preview-title"></strong><p id="publishing-preview-description"></p><p id="publishing-preview-tags"></p></details>
        <div class="action-row"><button type="button" id="save-metadata">Save publishing copy</button><button type="button" id="copy-metadata">Copy for publishing</button><span class="hint" id="publishing-status" role="status">${pkg.story?.publishing?.status === 'provisional' ? 'Provisional copy: the publishing request failed. Press Suggest new publishing copy before publishing.' : 'Saved separately from the script and camera plan.'}</span></div>
      </section>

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

      <details id="camera-advanced" class="advanced-panel"><summary>Camera timing and coordinates</summary>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:18px;">
        <h3 style="margin:0;">Camera sequence plan</h3>
        <button type="button" id="sync-timing-btn" class="secondary-btn">⏱️ Auto-sync camera beats with voice duration</button>
      </div>
      <p class="hint">Each shot should show the detail being spoken about. Choose the pacing, regenerate the camera plan, then review its framing in the preview.</p>
      <div class="camera-plan-toolbar">
        <label>Camera pacing<select id="camera-pacing">
          <option value="calm" ${project.editing_settings?.camera_pacing === 'calm' ? 'selected' : ''}>Calm — longer views</option>
          <option value="balanced" ${project.editing_settings?.camera_pacing === 'balanced' ? 'selected' : ''}>Balanced — moderate detail</option>
          <option value="detailed" ${!project.editing_settings?.camera_pacing || project.editing_settings.camera_pacing === 'detailed' ? 'selected' : ''}>Detailed — more narrative shots</option>
        </select></label>
        <label>AI color accents<select id="ai-visual-effects-mode">
          <option value="auto" ${project.editing_settings?.visual_effects_mode !== 'off' ? 'selected' : ''}>Plan tasteful spotlights</option>
          <option value="off" ${project.editing_settings?.visual_effects_mode === 'off' ? 'selected' : ''}>Keep existing effects</option>
        </select></label>
        <button type="button" id="regenerate-camera-btn" ${!project.captions?.cues?.length ? 'disabled' : ''}>Plan camera &amp; effects</button>
        <button type="button" id="restore-camera-btn" class="secondary-btn" ${!project.camera_plan_previous ? 'disabled' : ''}>Restore previous camera plan</button>
        <p id="camera-plan-budget" class="hint"></p>
        <p class="hint wide">Plan shots from the aligned narration and visible artwork details. With AI accents enabled, the AI also selects useful moments, builds the subject selections and checks the finished look. Manual effects are kept. Cloud planning and visual review may incur API charges.</p>
      </div>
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
      </details>
      <div style="display:flex;gap:10px;margin-top:12px;">
        <button type="button" id="add-beat">+ Add camera beat</button>
        <button type="button" class="primary save-package" id="save-package">Save script &amp; exact camera edits</button>
      </div>

      <details id="visual-effects-panel" class="visual-effects-editor"><summary>Optional visual effects</summary>
        <div class="visual-effects-heading">
          <div><h3>Color spotlight <span id="effects-count">Optional</span></h3><p class="hint">Guide the eye to a meaningful detail with a soft color spotlight. Your camera movement continues independently.</p></div>
          <div class="visual-effects-actions"><button type="button" id="plan-ai-effects" ${!project.captions?.cues?.length || !project.analysis?.result?.regions?.length ? 'disabled' : ''}>Plan spotlights with AI</button><button type="button" id="add-spotlight-effect">+ Spotlight at playhead</button></div>
        </div>
        <p class="hint effects-ai-help">AI adds accents only when they support the narration and the selection looks clean. It may choose none. Use <strong>Plan spotlights with AI</strong> to update effects while keeping your camera plan. Analyze the artwork and align the voice first. Manual effects are kept; cloud planning and review may incur API charges.</p>
        <div id="ai-effects-report" class="ai-effects-report" role="status" hidden></div>
        <div id="effects-empty-state" class="effects-empty-state"><strong>A small accent, at the right moment.</strong><p>Let AI plan and build a few useful spotlights, or add your own at the playhead. Preview the result with the camera movement before exporting.</p></div>
        <div id="effect-list"></div>
        <div class="effect-save-actions"><span>Save your spotlights before exporting.</span><button type="button" class="save-package save-effects">Save visual effects</button></div>
      </details>
    </article>
  `;

  applyPublishingCopy(pkg.metadata || {});
  $('#regenerate-metadata').addEventListener('click', async () => {
    try {
      const result = await withBusy($('#regenerate-metadata'), 'Writing publishing copy…', () => api(`/api/projects/${state.project.id}/metadata/suggestions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai_provider: $('#ai-provider-select')?.value || 'auto', script: $('#script-editor').value })
      }));
      applyPublishingCopy(result.metadata);
      drafts.mark('metadata');
      $('#publishing-status').textContent = 'New suggestions — choose a title and save when ready.';
    } catch (_) {}
  });
  $('#save-metadata').addEventListener('click', async () => {
    drafts.flush();
    try {
      const result = await withBusy($('#save-metadata'), 'Saving publishing copy…', () => api(`/api/projects/${state.project.id}/metadata`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(readPublishingEditor())
      }));
      state.project.package.metadata = result.package.metadata;
      applyPublishingCopy(result.package.metadata);
      $('#publishing-status').textContent = 'Publishing copy saved.';
      if ($('#draft-status') && !drafts.dirty.size) $('#draft-status').textContent = 'All edits saved';
      notify('Publishing copy saved. Your script, montage and video are preserved.', 'success');
    } catch (_) {}
  });
  $('#copy-metadata').addEventListener('click', async () => {
    const copy = readPublishingEditor();
    try {
      await navigator.clipboard.writeText(`${copy.title}\n\n${copy.description}\n\n${copy.hashtags.map((tag) => `#${tag.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')}`).filter((tag) => tag !== '#').join(' ')}`);
      $('#publishing-status').textContent = 'Copied title, description and hashtags.';
    } catch { notify('Clipboard unavailable. Select and copy the text in the fields.', 'error'); }
  });

  const beatList = $('#beat-list');
  const audioEl = $('#audio-preview');
  const actualAudioDur = (audioEl && audioEl.duration && !isNaN(audioEl.duration) && audioEl.duration > 0)
    ? audioEl.duration
    : (project.audio_duration || pkg.recommended_seconds || project.requested_seconds || 30);

  let rawBeats = (pkg.visual_beats || []).map((beat) => ({ ...beat }));
  if (rawBeats.length > 0 && actualAudioDur) {
    const lastBeat = rawBeats[rawBeats.length - 1];
    // If the last beat end timestamp exceeds actual audio duration (e.g. 30s when voice is 26s)
    if (parseFloat(lastBeat.end_seconds) > actualAudioDur) {
      lastBeat.end_seconds = Math.round(actualAudioDur * 10) / 10;
    }
  }

  const totalBeats = rawBeats.length || 1;
  rawBeats.forEach((beat, idx) => beatList.append(beatRow(beat, idx, totalBeats, actualAudioDur)));
  const updateCameraBudget = () => {
    const pace = { calm: 4.8, balanced: 3.8, detailed: 2.9 }[$('#camera-pacing').value];
    $('#camera-plan-budget').textContent = `Current plan: ${state.project.package.visual_beats.length} shots. Aim: about ${Math.max(1, Math.round(actualAudioDur / pace))} purposeful shots over ${actualAudioDur.toFixed(1)}s; the narration and visible details determine the final count.`;
  };
  $('#camera-pacing').addEventListener('change', updateCameraBudget);
  const updateCameraPlanLabel = () => { $('#regenerate-camera-btn').textContent = $('#ai-visual-effects-mode').value === 'auto' ? 'Plan camera & effects' : 'Plan camera only'; };
  $('#ai-visual-effects-mode').addEventListener('change', () => { updateCameraPlanLabel(); drafts.mark('package'); });
  updateCameraPlanLabel();
  updateCameraBudget();
  $('#regenerate-camera-btn').addEventListener('click', async () => {
    const pace = $('#camera-pacing').value;
    const visualEffectsMode = $('#ai-visual-effects-mode').value;
    if (drafts.dirty.has('package') && !(await savePackage(false))) return;
    try {
      const result = await withBusy($('#regenerate-camera-btn'), visualEffectsMode === 'auto' ? 'Planning shots and reviewing spotlights...' : 'Planning narration-led shots...', () => api(`/api/projects/${state.project.id}/camera-plan`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ camera_pacing: pace, visual_effects_mode: visualEffectsMode, ai_provider: $('#ai-provider-select').value }),
      }));
      setProject(result); $('#camera-advanced').open = true;
      if (visualEffectsMode === 'auto') $('#visual-effects-panel').open = true;
      notify(visualEffectsMode === 'auto' ? 'Camera plan ready. Review the AI accent results and preview the montage before export.' : 'New camera plan ready. Your existing effects were kept.', 'success');
    } catch (_) {}
  });
  $('#restore-camera-btn').addEventListener('click', async () => {
    if (drafts.dirty.has('package') && !(await savePackage(false))) return;
    try {
      setProject(await withBusy($('#restore-camera-btn'), 'Restoring camera plan...', () => api(`/api/projects/${state.project.id}/camera-plan/restore`, { method: 'POST' })));
      $('#camera-advanced').open = true;
    } catch (_) {}
  });
  const effectList = $('#effect-list');
  (pkg.visual_effects || []).forEach((effect) => effectList.append(effectRow(effect)));
  updateEffectListState();
  renderEffectsPlanReport();
  $('#plan-ai-effects').addEventListener('click', async () => {
    if (drafts.dirty.has('package') && !(await savePackage(false))) return;
    try {
      const result = await withBusy($('#plan-ai-effects'), 'Planning and reviewing color accents...', () => api(`/api/projects/${state.project.id}/effects/plan`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai_provider: $('#ai-provider-select')?.value || 'auto', visual_effects_mode: 'auto' }),
      }));
      setProject(result); $('#visual-effects-panel').open = true;
      $('#ai-effects-report').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      notify(result.effects_report?.status === 'unavailable' ? 'AI accents could not be completed. See the details; your camera and existing effects are kept.' : 'AI accent review complete. Preview the result with the camera movement.', result.effects_report?.status === 'unavailable' ? 'error' : 'success');
    } catch (_) {}
  });
  $('.save-effects').addEventListener('click', () => savePackage(true));

  initInteractiveMap();
  updateFocalMapPins();
  drawCanvasPreviewFrame(0);

  const syncBtn = $('#sync-timing-btn');
  if (syncBtn) {
    syncBtn.addEventListener('click', async () => {
      if (drafts.dirty.has('package') && !(await savePackage(false))) return;
      try {
        const updated = await withBusy(syncBtn, 'Mapping spoken details...', () => api(`/api/projects/${state.project.id}/captions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            speech_model: $('#speech-model')?.value || 'small',
            device: 'auto',
            edit_sync_mode: $('#edit-sync-mode')?.value || 'hybrid',
            editing_quality: $('#editing-quality')?.value || 'cinematic',
            camera_pacing: $('#camera-pacing')?.value || 'detailed',
            visual_effects_mode: $('#ai-visual-effects-mode')?.value || 'auto',
            ai_provider: $('#ai-provider-select')?.value || 'auto'
          })
        }));
        setProject(updated);
        notify('Every narration segment is now mapped to its matching visible region.', 'success');
      } catch (_) {}
    });
  }

  $('#add-beat').addEventListener('click', () => {
    $('#camera-advanced').open = true;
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

  $('#save-package').addEventListener('click', () => savePackage(true));
  $('#add-spotlight-effect').addEventListener('click', () => {
    const start = Math.max(0, Number(state.previewTime || 0));
    const phrase = previewCaptionAt(start, state.project?.format === 'vertical');
    const timing = visualEffects.suggestEffectTiming(start, getCameraTimelineDuration(), phrase);
    effectList.append(effectRow({ ...timing, ...visualEffects.EFFECT_PRESETS.balanced, snap_camera: false }));
    updateEffectListState();
    effectList.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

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
      const estSecNum = (words / 2.5);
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
        const label = isAudioUploaded ? 'voice duration' : 'target duration';
        // Words per second must match the estimate above (2.5 words/s).
        if (diff <= 3) {
          statusEl.innerHTML = `<span class="pacing-ok">Matches the ${label}: ${targetDuration.toFixed(1)}s (script est. ${estSec}s).</span>`;
        } else if (estSecNum > targetDuration) {
          statusEl.innerHTML = `<span class="pacing-warn">Longer than the ${label} (${estSec}s vs ${targetDuration.toFixed(1)}s). Trim about ${Math.round((estSecNum - targetDuration) * 2.5)} words.</span>`;
        } else {
          statusEl.innerHTML = `<span class="pacing-info">Shorter than the ${label} (${estSec}s vs ${targetDuration.toFixed(1)}s). Add about ${Math.round((targetDuration - estSecNum) * 2.5)} words for full length.</span>`;
        }
      }
    };

    scriptEditor.addEventListener('input', updatePacing);
    updatePacing();
  }
}

function readPublishingEditor() {
  const title = $('#meta-title')?.value || '';
  return {
    title,
    title_alternatives: (state.publishingTitles || []).filter((item) => item.toLowerCase() !== title.trim().toLowerCase()).slice(0, 2),
    description: $('#meta-description')?.value || '',
    hashtags: ($('#meta-hashtags')?.value || '').split(',').map((tag) => tag.trim()).filter(Boolean),
  };
}

function applyPublishingCopy(copy) {
  if (!$('#meta-title')) return;
  $('#meta-title').value = copy.title || '';
  $('#meta-description').value = copy.description || '';
  $('#meta-hashtags').value = (copy.hashtags || []).map((tag) => `#${tag.replace(/^#+/, '')}`).join(', ');
  state.publishingTitles = [...new Set([copy.title, ...(copy.title_alternatives || [])].filter(Boolean))];
  const options = $('#title-options');
  options.replaceChildren();
  if (state.publishingTitles.length > 1) state.publishingTitles.forEach((title, index) => {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = title; button.dataset.title = title;
    button.setAttribute('aria-label', `${index === 0 ? 'Recommended title' : 'Alternative title'}: ${title}`);
    button.addEventListener('click', () => {
      $('#meta-title').value = title; drafts.mark('metadata'); updatePublishingPreview();
    });
    options.append(button);
  });
  updatePublishingPreview();
}

function updatePublishingPreview() {
  if (!$('#meta-title')) return;
  const copy = readPublishingEditor();
  $('#title-count').textContent = `${copy.title.length}/90 characters · aim for 35–65`;
  $('#description-count').textContent = `${copy.description.length}/1,200 characters`;
  $('#publishing-preview-title').textContent = copy.title;
  $('#publishing-preview-description').textContent = copy.description;
  $('#publishing-preview-tags').textContent = copy.hashtags.map((tag) => `#${tag.replace(/^#+/, '')}`).join(' ');
  for (const button of document.querySelectorAll('#title-options button')) button.setAttribute('aria-pressed', String(button.dataset.title === copy.title));
}

function readPackageEditor() {
  if (!state.project?.id || !document.querySelector('.beat-row')) return null;
  const audioEl = $('#audio-preview');
  const actualAudioDur = (audioEl && audioEl.duration && !isNaN(audioEl.duration) && audioEl.duration > 0)
    ? audioEl.duration
    : (state.project?.audio_duration || state.project?.requested_seconds || 30);

  const rows = [...document.querySelectorAll('.beat-row')];
  const visual_beats = rows.map((row, idx) => readBeatRow(row, idx === rows.length - 1 ? actualAudioDur : 0));
  const visual_effects = [...document.querySelectorAll('.effect-row')].map(readEffectRow);

  return {
    script: $('#script-editor')?.value || state.project.package?.script || '',
    visual_beats,
    visual_effects,
    visual_effects_mode: $('#ai-visual-effects-mode')?.value || state.project.editing_settings?.visual_effects_mode || 'auto',
    title: $('#meta-title')?.value ?? state.project.package?.metadata?.title ?? '',
    description: $('#meta-description')?.value ?? state.project.package?.metadata?.description ?? '',
    hashtags: ($('#meta-hashtags')?.value || '').split(',').map((tag) => tag.trim()).filter(Boolean),
    title_alternatives: readPublishingEditor().title_alternatives,
    sources_reviewed: Boolean($('#claims-reviewed') ? $('#claims-reviewed').checked : state.project.package?.sources_reviewed)
  };

}

async function savePackage(showNotification = true) {
  const payload = readPackageEditor();
  if (!payload) return false;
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
      'openai-multimodal': 'OpenAI multimodal director',
      'groq-multimodal': 'Groq multimodal director',
      'local-fallback': 'Local semantic director',
    };
    const sourceLabel = sourceLabels[report.director_source] || report.director_source || 'Semantic director';
    editingHtml = `
      <div class="result-card" style="margin-bottom:16px;">
        <h3>Semantic edit director</h3>
        <p><strong>${escapeHtml(sourceLabel)}</strong></p>
        <p><strong>${Number(report.shots || 0)} shots</strong> · ${Number(report.cuts || 0)} intentional cuts · ${Number(report.distinct_regions || 0)} visual regions · structural checks ${Number(report.quality_score || 0)}/100</p>
        ${(report.warnings || []).map((warning) => `<p class="quality-warning">${escapeHtml(warning)}</p>`).join('')}
        ${(report.automatic_repairs || []).length ? `<p class="hint">Automatic repairs: ${escapeHtml(report.automatic_repairs.join('. '))}.</p>` : ''}
        <p class="hint">Median shot ${Number(report.median_shot_seconds || 0).toFixed(1)}s · range ${Number(report.min_shot_seconds || 0).toFixed(1)}–${Number(report.max_shot_seconds || 0).toFixed(1)}s · ${report.quality_passed ? 'timeline and framing checks passed' : 'review recommended'}. Camera motion is checked on the rendered video.</p>
      </div>
    `;
  }

  let videoHtml = '';
  if (project.files.video) {
    const qa = project.render?.camera_quality;
    const qaHtml = qa ? `<p class="hint">Camera QA: ${qa.quality_passed ? '✓ passed' : 'review needed'} · ${escapeHtml(qa.engine || '')} · ${Number(qa.fps || 0)} fps · ${Number(qa.border_exposure_frames || 0)} exposed-border frames · ${Math.round(Number(qa.stable_frame_ratio || 0) * 100)}% stationary frames</p>` : '';
    const sound = project.render?.sound_mix_report;
    const soundHtml = sound ? `<details class="result-card"><summary>Sound and ending details</summary><p>${escapeHtml(sound.voice?.source || 'Voice')}: ${escapeHtml(sound.voice?.processing || 'unchanged')}; static gain ${Number(sound.voice?.applied_gain_db || 0).toFixed(1)} dB. No loudness target is certified.${sound.output?.measured ? ` Measured export: ${Number(sound.output.integrated_lufs).toFixed(1)} LUFS integrated, ${Number(sound.output.true_peak_dbtp).toFixed(1)} dBTP true peak${sound.output.preset === 'mobile' ? ` (mobile preset −14 LUFS / −1 dBTP: ${sound.output.within_mobile_target ? 'within range' : 'not reached'})` : ''}.` : ''}</p><p>Ending: ${escapeHtml(project.render?.ending_mode || 'legacy')} · ${Number(project.render?.outro_seconds || 0).toFixed(1)} seconds. Music ${sound.music_used ? 'included' : 'not included'}; ${Number(sound.accent_count || 0)} payoff accents.</p><p>Recorded review for this exact media: voice audition ${sound.review?.voice_auditioned ? 'yes' : 'pending'}; silent visual review ${sound.review?.silent_video_reviewed ? 'yes' : 'pending'}.</p>${(project.render?.presentation_warnings || []).map(warning => `<p class="quality-warning">${escapeHtml(warning)}</p>`).join('')}<p class="hint">${escapeHtml(sound.note || '')}</p></details>` : '';
    videoHtml = `
      <div class="result-card">
        <h3>🎬 Final Rendered MP4</h3>
        <p><a class="primary-link" href="${project.files.video}" download>Download final.mp4</a></p>
        <video class="video-preview" controls src="${fileUrl(project.files.video)}"></video>
        <p class="hint">${escapeHtml(project.render?.note || '')}</p>
        ${qaHtml}
        ${soundHtml}
      </div>
    `;
  }

  const cpuFallback = project.captions?.device === 'cpu' && (project.captions?.acceleration_fallback || /GPU.*failed.*CPU/i.test(project.caption_alignment_warning || ''));
  const cpuInfo = cpuFallback ? '<p class="processing-info">Voice alignment completed on the CPU because GPU acceleration was unavailable. This does not block video export.</p>' : '';
  const uncertainWords = (project.captions?.words || []).filter((word) => Number(word.confidence) < .5 && Number.isFinite(Number(word.start)) && Number.isFinite(Number(word.end)));
  const lowConfidence = project.captions?.low_confidence_words || uncertainWords.length;
  const confidenceHint = lowConfidence ? `<p class="quality-warning">Check the timing of ${Number(lowConfidence)} low-confidence caption words against the voice-over: ${uncertainWords.slice(0, 8).map((word) => `<button type="button" class="alignment-word" data-time="${Math.max(0, Number(word.start) - .25)}">${escapeHtml(word.word)} (${Number(word.start).toFixed(2)}–${Number(word.end).toFixed(2)}s)</button>`).join(' ')}${lowConfidence > 8 ? ' More words are listed in the subtitle editor.' : ''}</p>` : '';
  const alignmentWarning = cpuFallback && /GPU.*failed.*CPU/i.test(project.caption_alignment_warning || '') ? '' : project.caption_alignment_warning;
  const warning = cpuInfo + [alignmentWarning, project.editing_warning].filter(Boolean).map((text) => `<p class="quality-warning">${escapeHtml(text)}</p>`).join('') + confidenceHint;
  target.innerHTML = `${warning}${editingHtml}${captionsHtml}${videoHtml}`;
  const consistency = project.captions?.concordance;
  if (consistency) {
    const details = document.createElement('details'); details.className = 'result-card';
    const summary = document.createElement('summary'); summary.textContent = consistency.requires_review ? 'Voice consistency — listen to flagged moments' : 'Voice consistency checks'; details.append(summary);
    const note = document.createElement('p'); note.className = 'hint'; note.textContent = consistency.note || 'ASR differences require audition, especially foreign names.'; details.append(note);
    const list = document.createElement('ul');
    for (const text of consistency.issues || []) { const item = document.createElement('li'); item.textContent = text; list.append(item); }
    for (const row of [...(consistency.unrecognised_script_words || []), ...(consistency.unexpected_speech || [])].slice(0, 20)) {
      const item = document.createElement('li'), button = document.createElement('button'); button.type = 'button';
      button.textContent = `${row.word} · ${Number(row.start || 0).toFixed(2)}s · listen`;
      button.addEventListener('click', () => { const audio = $('#audio-preview'); if (audio && !audio.hidden) { audio.currentTime = Math.max(0, Number(row.start) || 0); audio.play().catch(() => {}); } });
      item.append(button); list.append(item);
    }
    details.append(list); target.prepend(details);
  }
  for (const button of target.querySelectorAll('.alignment-word')) button.addEventListener('click', () => {
    const audio = $('#audio-preview');
    if (audio) { audio.currentTime = Number(button.dataset.time); audio.play().catch(() => {}); }
  });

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
    const updatedProject = await withBusy(input, 'Uploading media...', () => api(`/api/projects/${state.project.id}/${slot}`, { method: 'POST', body: form }));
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
  // The preset is chosen once, at creation; later changes go through Presentation & sound.
  if (state.project?.id) delete payload.shorts_preset; else payload.shorts_preset = form.get('shorts_preset') === 'on' && payload.format !== 'horizontal';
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
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    } catch (_) {}
  }

  try { setProject(await withBusy(button, 'Creating…', () => api('/api/projects', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}))); notify('Project created. Upload the artwork image to continue.', 'success'); window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
});

$('#image-input').addEventListener('change', (event) => upload('image', event.currentTarget));
$('#audio-input').addEventListener('change', (event) => upload('audio', event.currentTarget));
/** The script for a voice tool outside Studio: the same words, one paragraph per
 * story passage, so the voice pauses between passages (a clear pause after the
 * hook also lets hook variants be joined cleanly). */
function voiceScriptText(project) {
  const script = String(project?.package?.script || '').trim(), beats = project?.package?.story?.narrative_beats || [];
  const parts = []; let position = 0;
  for (const beat of beats) {
    const excerpt = String(beat?.excerpt || '').trim(), at = excerpt ? script.indexOf(excerpt, position) : -1;
    if (at < 0) return script;
    const gap = script.slice(position, at).trim(); if (gap) parts.push(gap);
    parts.push(excerpt); position = at + excerpt.length;
  }
  const rest = script.slice(position).trim(); if (rest) parts.push(rest);
  return parts.length > 1 ? parts.join('\n\n') : script;
}
$('#copy-voice-script').addEventListener('click', async () => {
  const status = $('#copy-voice-script-status'), project = state.project; status.hidden = false;
  try {
    await navigator.clipboard.writeText(voiceScriptText(project));
    status.textContent = `${project.package?.status === 'editor_approved' ? '' : 'This script is not approved yet. '}Copied. Paste it into ElevenLabs, generate the voice, then upload the file here; captions are aligned to these exact words.`;
  } catch { status.textContent = 'The script could not be copied; select it in the script panel instead.'; }
});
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
$('#render-profile')?.addEventListener('change', () => drawCanvasPreviewFrame(state.previewTime));
$('#render-fps')?.addEventListener('change', () => drawCanvasPreviewFrame(state.previewTime));
$('#research-button').addEventListener('click', async () => { const button = $('#research-button'); try { const provider=$('#ai-provider-select')?.value || 'auto'; setProject(await withBusy(button, 'Researching & analyzing…', () => api(`/api/projects/${state.project.id}/research?vision_model=${encodeURIComponent($('#vision-model').value)}&ai_provider=${encodeURIComponent(provider)}`, {method:'POST'}))); notify('Research and image analysis are ready. Verify the sources, then generate the English package.', 'success'); } catch (_) {} });
$('#package-button').addEventListener('click', async () => {
  const button = $('#package-button');
  try {
    setProject(await withBusy(button, 'Writing and verifying the story…', async () => {
      const project = state.project, body = JSON.stringify({ text_model: $('#text-model').value, ai_provider: $('#ai-provider-select')?.value || 'auto' });
      const request = () => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      if (project.requested_seconds >= 30 && project.requested_seconds <= 90 && project.analysis?.result?.regions?.length) {
        return window.StoryDirector.draft({ project, api, request });
      }
      return api(`/api/projects/${project.id}/package`, request());
    }));
    notify('Draft generated. Review every statement and approve the final script.', 'success');
  } catch (_) {}
});
$('#captions-button').addEventListener('click', async () => { if (drafts.dirty.has('package') && !(await savePackage(false))) return; const button = $('#captions-button'); try { const syncMode = $('#edit-sync-mode')?.value || 'hybrid'; setProject(await withBusy(button, 'Aligning voice & synchronizing edit…', () => api(`/api/projects/${state.project.id}/captions`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({timing_mode:$('#caption-timing-mode')?.value || 'script-timing-v1',speech_model:$('#speech-model')?.value || 'small',device:'auto',editing_quality:$('#editing-quality')?.value || 'cinematic',edit_sync_mode:syncMode,visual_effects_mode:$('#ai-visual-effects-mode')?.value || 'auto',ai_provider:$('#ai-provider-select')?.value || 'auto'})}))); notify(syncMode === 'regenerate' ? 'Voice alignment and a new semantic montage are ready.' : syncMode === 'keep_original' ? 'Captions aligned; the original montage was preserved.' : 'Captions aligned; the original montage was synchronized to the real voice.', 'success'); } catch (_) {} });
$('#render-button').addEventListener('click', async () => {
  const button = $('#render-button');
  try {
    const renderOptions = {
      render_profile: $('#render-profile')?.value || 'final',
      fps: Number($('#render-fps')?.value || 60),
      burn_captions: $('#burn-captions').checked,
      caption_position: $('#caption-position')?.value || 'adaptive',
      caption_size: $('#caption-size')?.value || 'medium',
      caption_style: $('#caption-style')?.value || 'cinematic',
      editing_quality: $('#editing-quality')?.value || 'cinematic',
      use_music: $('#use-music').checked
    };
    if (drafts.dirty.has('settings')) return notify('Save the project settings before rendering.', 'error');
    const pendingSrt = drafts.dirty.has('captions') ? $('#srt-editor')?.value : null;
    const planSaved = await savePackage(false);
    if (!planSaved) {
      notify('The visible camera plan could not be saved, so rendering was stopped to prevent a preview mismatch.', 'error');
      return;
    }
    if (pendingSrt != null) {
      const updated = await api(`/api/projects/${state.project.id}/captions`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ srt_content: pendingSrt }) });
      setProject(updated);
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
    const hasGeminiKey = Boolean(health.ai?.gemini_configured);
    const hasGroqKey = Boolean(health.ai?.groq_configured);
    const hasOpenAIKey = Boolean(health.ai?.openai_configured);
    const localReady = Boolean(health.ai?.ollama?.model_ready);
    const aiReady = Boolean(hasOpenAIKey || localReady || hasGroqKey || hasGeminiKey || health.ai?.gemini_configured || health.ai?.groq_configured);
    const ffmpegReady = Boolean(health.ffmpeg?.available);
    const engineReady = Boolean(health.local_engine?.available);
    status.className = aiReady && ffmpegReady && engineReady ? 'status ok' : 'status pending';
    status.textContent = `${aiReady ? 'AI ready' : 'AI setup needed'} • ${engineReady ? 'Local engine ready' : 'Local engine missing'} • ${ffmpegReady ? 'FFmpeg ready' : 'FFmpeg missing'}`;
    const providerStatus = $('#ai-provider-status');
    const pullButton = $('#pull-local-model-btn');
    if (providerStatus) {
      const localText = localReady ? 'Local Qwen installed' : health.ai?.ollama?.available ? 'Ollama running; Qwen not downloaded' : 'Ollama not installed/running';
      providerStatus.textContent = `${localText} • ${hasOpenAIKey ? 'OpenAI key saved' : 'OpenAI key not set'} • ${hasGroqKey ? 'Groq key saved' : 'Groq key not set'} • ${hasGeminiKey ? 'Gemini key saved' : 'Gemini key not set'} · Availability and response quality are checked during generation.`;
    }
    if (pullButton) pullButton.hidden = !health.ai?.ollama?.available || localReady;
  } catch (error) {
    $('#system-status').className = 'status error';
    $('#system-status').textContent = 'Server health check failed';
  }
}

async function restoreLastProject() {
  const projectId = localStorage.getItem('art-story-video-project-id') || state.preferences?.last_project_id;
  if (!projectId) return;
  try {
    setProject(await openProject(projectId));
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
    actions.className = 'button-row';

    const resume = document.createElement('button');
    resume.type = 'button'; resume.textContent = 'Resume';
    resume.className = 'secondary-btn';
    resume.addEventListener('click', async () => {
      try {
        setProject(await withBusy(resume, 'Opening…', () => openProject(project.id)));
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch (_) {}
    });

    const del = document.createElement('button');
    del.type = 'button'; del.textContent = 'Delete';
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

async function initApiKeyControls() {
  let savedOpenAIModel = '';
  let savedMyVoiceDirectory = '', savedMyVoiceId = '';
  const provider = $('#ai-provider-select');
  provider.value = localStorage.getItem('ai_provider') || 'auto';
  provider.addEventListener('change', () => {
    localStorage.setItem('ai_provider', provider.value);
    api('/api/editor-state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ai_provider: provider.value }) }).catch(() => {});
  });
  try {
    const legacy = { gemini: localStorage.getItem('gemini_api_key'), groq: localStorage.getItem('groq_api_key') };
    if (legacy.gemini || legacy.groq) {
      await api('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(Object.entries(legacy).filter(([, value]) => value))) });
      localStorage.removeItem('gemini_api_key'); localStorage.removeItem('groq_api_key');
    }
    const settings = await api('/api/settings');
    $('#music-directory').value = settings.music_directory;
    $('#myvoice-directory').value = settings.myvoice_directory || '';
    $('#myvoice-voice-id').value = settings.myvoice_voice_id || '';
    savedMyVoiceDirectory = settings.myvoice_directory || ''; savedMyVoiceId = settings.myvoice_voice_id || '';
    $('#gemini-model-setting').value = settings.gemini_model;
    $('#groq-model-setting').value = settings.groq_model;
    $('#openai-model-setting').value = settings.openai_model;
    $('#openai-writing-model-setting').value = settings.openai_writing_model || '';
    $('#openai-writing-effort-setting').value = settings.openai_writing_effort || 'medium';
    savedOpenAIModel = settings.openai_model;
    $('#openai-key-input').placeholder = settings.openai_configured ? 'Saved securely — enter to replace' : 'OpenAI API key';
    $('#vision-model').value = settings.gemini_model; $('#text-model').value = settings.gemini_model;
    $('#gemini-key-input').placeholder = settings.gemini_configured ? 'Saved securely ? enter to replace' : 'Gemini API key';
    $('#groq-key-input').placeholder = settings.groq_configured ? 'Saved securely ? enter to replace' : 'Groq API key';
    if (settings.warning) notify(settings.warning, 'error');
  } catch (error) { notify(error.message, 'error'); }
  $('#save-ai-settings-btn').addEventListener('click', async () => {
    try {
      const payload = { openai_model: $('#openai-model-setting').value, openai_writing_model: $('#openai-writing-model-setting').value.trim(), openai_writing_effort: $('#openai-writing-effort-setting').value, music_directory: $('#music-directory').value, myvoice_directory: $('#myvoice-directory').value, myvoice_voice_id: $('#myvoice-voice-id').value, gemini_model: $('#gemini-model-setting').value, groq_model: $('#groq-model-setting').value };
      if ($('#gemini-key-input').value.trim()) payload.gemini = $('#gemini-key-input').value.trim();
      if ($('#openai-key-input').value.trim()) payload.openai = $('#openai-key-input').value.trim();
      if ($('#groq-key-input').value.trim()) payload.groq = $('#groq-key-input').value.trim();
      if ($('#clear-saved-keys').checked) { payload.gemini = ''; payload.groq = ''; payload.openai = ''; }
      await withBusy($('#save-ai-settings-btn'), 'Saving settings...', () => api('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }));
      $('#vision-model').value = payload.gemini_model; $('#text-model').value = payload.gemini_model;
      $('#openai-key-input').value = ''; $('#openai-check-status').textContent = ''; $('#gemini-key-input').value = ''; $('#groq-key-input').value = ''; $('#clear-saved-keys').checked = false;
      const settings = await api('/api/settings');
      savedOpenAIModel = settings.openai_model;
      savedMyVoiceDirectory = settings.myvoice_directory; savedMyVoiceId = settings.myvoice_voice_id;
      $('#myvoice-check-status').textContent = ''; $('#myvoice-check-details').replaceChildren();
      $('#myvoice-service-status').textContent = ''; $('#myvoice-service-details').replaceChildren();
      for (const name of ['openai', 'gemini', 'groq']) $(`#${name}-key-input`).placeholder = settings[`${name}_configured`] ? 'Saved securely — enter to replace' : `${name === 'openai' ? 'OpenAI' : name === 'gemini' ? 'Gemini' : 'Groq'} API key`;
      notify('Settings saved. API keys are protected by Windows for your account.', 'success');
      await checkHealth(); await loadMusicLibrary();
    } catch (_) {}
  });
  $('#check-openai-btn').addEventListener('click', async () => {
    const status = $('#openai-check-status');
    if ($('#openai-key-input').value.trim() || $('#openai-model-setting').value.trim() !== savedOpenAIModel) { status.textContent = 'Save AI settings before checking the new key or model.'; return; }
    status.textContent = 'Checking saved key and model access...';
    try {
      const result = await withBusy($('#check-openai-btn'), 'Checking...', () => api('/api/ai/openai/check', { method: 'POST' }));
      status.textContent = `${result.model}: ${result.message}`;
    } catch (error) { status.textContent = error.message; }
  });
  $('#check-myvoice-btn').addEventListener('click', async () => {
    const status = $('#myvoice-check-status'), details = $('#myvoice-check-details');
    details.replaceChildren();
    if ($('#myvoice-directory').value.trim() !== savedMyVoiceDirectory || $('#myvoice-voice-id').value.trim().toLowerCase() !== savedMyVoiceId) {
      status.textContent = 'Save settings before checking a different MyVoice folder or voice.';
      return;
    }
    const button = $('#check-myvoice-btn');
    const checkedDirectory = savedMyVoiceDirectory, checkedVoice = savedMyVoiceId;
    button.disabled = true;
    status.textContent = 'Checking the reference, model files and CPU imports. This can take up to a few minutes.';
    try {
      const result = await api('/api/voice/providers/myvoice/preflight', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ check_engines: true }) });
      if (checkedDirectory !== savedMyVoiceDirectory || checkedVoice !== savedMyVoiceId
        || $('#myvoice-directory').value.trim() !== checkedDirectory || $('#myvoice-voice-id').value.trim().toLowerCase() !== checkedVoice) {
        status.textContent = 'Settings changed during the check. Save settings and check the installation again.'; return;
      }
      status.textContent = result.ready ? `${result.voice?.name || 'Saved voice'}: installation verified. GPU synthesis has not been tested.` : 'MyVoice needs attention before speech generation can be connected.';
      const items = [...(result.issues || []), ...(result.warnings || []), ...(result.engines || []).flatMap((engine) => [
        `${engine.name || engine.id}: ${engine.ready ? 'ready' : 'needs attention'}`,
        ...(engine.issues || []).slice(0, 4).map(issue => `${engine.name || engine.id}: ${issue}`),
      ])];
      for (const text of items) { const row = document.createElement('li'); row.textContent = text; details.append(row); }
      if (result.voice?.reference_sha256) { const row = document.createElement('li'); row.textContent = `Reference fingerprint: ${result.voice.reference_sha256.slice(0, 16)}…`; details.append(row); }
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });
  for (const id of ['myvoice-directory', 'myvoice-voice-id']) $(`#${id}`).addEventListener('input', () => {
    $('#myvoice-check-status').textContent = 'Save settings and check the selected installation again.';
    $('#myvoice-check-details').replaceChildren();
    $('#myvoice-service-status').textContent = 'Save settings and check the running service again.';
    $('#myvoice-service-details').replaceChildren();
  });
  $('#check-myvoice-service-btn').addEventListener('click', async () => {
    const status = $('#myvoice-service-status'), details = $('#myvoice-service-details');
    details.replaceChildren();
    const checkedDirectory = savedMyVoiceDirectory, checkedVoice = savedMyVoiceId;
    const current = () => checkedDirectory === savedMyVoiceDirectory && checkedVoice === savedMyVoiceId
      && $('#myvoice-directory').value.trim() === checkedDirectory && $('#myvoice-voice-id').value.trim().toLowerCase() === checkedVoice;
    if (!current()) { status.textContent = 'Save settings before checking a different MyVoice folder or voice.'; return; }
    const button = $('#check-myvoice-service-btn');
    button.disabled = true; status.textContent = 'Checking the running MyVoice service and saved voice…';
    try {
      const result = await api('/api/voice/providers/myvoice/status');
      if (!current() || result.voice?.id !== checkedVoice) { status.textContent = 'Settings changed during the check. Save settings and check the service again.'; return; }
      status.textContent = `${result.voice.name}: connected to MyVoice. ${result.ready ? 'A local engine is available.' : 'The local engines need attention.'}`;
      const rows = [...(result.engines || []).map(engine => `${engine.id}: ${engine.ready ? 'available' : 'unavailable'}`),
        `Available interpretations: ${(result.profiles || []).map(profile => profile.label).join(', ')}`];
      for (const text of rows) { const item = document.createElement('li'); item.textContent = text; details.append(item); }
    } catch (error) {
      status.textContent = current() ? error.message : 'Settings changed during the check. Save settings and check the service again.';
    } finally { button.disabled = false; }
  });
  $('#pull-local-model-btn')?.addEventListener('click', async () => {
    try {
      await withBusy($('#pull-local-model-btn'), 'Downloading local model...', () => api('/api/ai/ollama/pull', { method: 'POST' }));
      await checkHealth();
    } catch (_) {}
  });
}

/** Word target hint and selected duration preset; reading the form never marks it edited. */
function updateDurationHint() {
  const secInput = $('#requested-seconds-input');
  const hint = $('#target-words-hint');
  if (!secInput || !hint) return;
  const val = Math.max(5, Math.min(600, parseInt(secInput.value, 10) || 60));
  const targetWords = Math.round(val * 2.5);
  hint.textContent = `Target narration: ~${targetWords} words for ${val}s (~2.5 words/sec, measured on real voice-overs).`;
  document.querySelectorAll('.preset-btn').forEach((btn) => btn.setAttribute('aria-pressed', String(Number(btn.dataset.sec) === val)));
}

function initDurationControls() {
  const secInput = $('#requested-seconds-input');
  const updateHint = updateDurationHint;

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

async function initialize() {
  await Promise.all([captionLayoutReady, visualEffectsReady]);
  try { state.preferences = await api('/api/editor-state'); } catch { state.preferences = {}; }
  if (!localStorage.getItem('ai_provider') && state.preferences.ai_provider) localStorage.setItem('ai_provider', state.preferences.ai_provider);
  await initApiKeyControls();
  initDurationControls();
  await Promise.allSettled([checkHealth(), loadMusicLibrary(), restoreLastProject(), loadRecentProjects()]);
}
initialize();

