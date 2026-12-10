const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-browser-'));
function audio(seconds = 1) {
  const size = seconds * 16000 * 2;
  const buffer = Buffer.alloc(44 + size);
  buffer.write('RIFF'); buffer.writeUInt32LE(36 + size, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24); buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(size, 40);
  return buffer;
}
async function main() {
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), ART_VIDEO_DATA_DIR: data, OLLAMA_URL: 'http://127.0.0.1:1' };
  delete env.GEMINI_API_KEY; delete env.GROQ_API_KEY; delete env.OPENAI_API_KEY;
  const server = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'server.ts'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  server.stdout.on('data', (chunk) => logs += chunk);
  server.stderr.on('data', (chunk) => logs += chunk);
  let browser;
  try {
    for (let attempt = 0; ; attempt++) {
      try { if ((await fetch(base)).ok) break; } catch {}
      if (attempt > 100) throw new Error('Server failed to start: ' + logs);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => dialog.accept());
    await page.goto(base);
    await page.locator('#system-status').filter({ hasText: 'FFmpeg ready' }).waitFor();
    const python = process.env.ART_VIDEO_PYTHON || path.join(root, '.venv311', 'Scripts', 'python.exe');
    const samples = spawnSync(python, ['tests/camera-preview-samples.py'], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(samples.status, 0, samples.stderr);
    for (const sample of JSON.parse(samples.stdout)) {
      const actual = await page.evaluate((test) => test.samples.map(({ frame }) => {
        const sampleFps = test.fps || 30;
        const pose = renderedCameraPoseAt(test.beats, (frame + .001) / sampleFps, 6, sampleFps, 1, test.frame || null);
        return [pose.x, pose.y, pose.zoom];
      }), sample);
      actual.forEach((pose, index) => pose.forEach((value, axis) => assert.ok(Math.abs(value - sample.samples[index].pose[axis]) < 1e-8, 'Camera preview must match exported motion')));
    }
    await page.locator('.settings-panel > summary').click();
    await page.locator('.myvoice-settings summary').click();
    const savedMyVoiceDirectory = await page.locator('#myvoice-directory').inputValue();
    await page.locator('#myvoice-directory').fill('C:\\unsaved-myvoice');
    await page.locator('#check-myvoice-btn').click();
    await page.locator('#myvoice-check-status').filter({ hasText: 'Save settings' }).waitFor();
    await page.locator('#myvoice-directory').fill(savedMyVoiceDirectory);
    const voiceName = '<img src=x onerror=alert(1)> Joseff';
    let voiceChecks = 0;
    let releaseVoiceCheck;
    const pendingVoiceCheck = new Promise(resolve => releaseVoiceCheck = resolve);
    await page.route('**/api/voice/providers/myvoice/preflight', async route => {
      voiceChecks++;
      if (voiceChecks === 3) await pendingVoiceCheck;
      await route.fulfill({ json: voiceChecks === 1
        ? { ready: false, issues: ['Synthetic missing reference'], engines: [] }
        : { ready: true, voice: { name: voiceName, reference_sha256: 'a'.repeat(64) }, issues: [], engines: [{ id: 'indextts', ready: true }] } });
    });
    await page.locator('#check-myvoice-btn').click();
    await page.locator('#myvoice-check-details').filter({ hasText: 'Synthetic missing reference' }).waitFor();
    await page.locator('#check-myvoice-btn').click();
    await page.locator('#myvoice-check-status').filter({ hasText: voiceName }).waitFor();
    assert.equal(await page.locator('#myvoice-check-status img').count(), 0, 'Saved voice names must be rendered as text');
    assert.equal(voiceChecks, 2);
    const thirdVoiceRequest = page.waitForRequest('**/api/voice/providers/myvoice/preflight');
    await page.locator('#check-myvoice-btn').click();
    await thirdVoiceRequest;
    await page.locator('#myvoice-directory').fill('C:\\changed-during-check');
    releaseVoiceCheck();
    await page.locator('#myvoice-check-status').filter({ hasText: 'Settings changed during the check' }).waitFor();
    assert.equal(await page.locator('#myvoice-check-details li').count(), 0, 'A check for stale settings must not be presented as current');
    await page.locator('#myvoice-directory').fill(savedMyVoiceDirectory);
    await page.unroute('**/api/voice/providers/myvoice/preflight');
    const selectedVoice = await page.locator('#myvoice-voice-id').inputValue();
    let serviceChecks = 0, releaseServiceCheck;
    const pendingServiceCheck = new Promise(resolve => releaseServiceCheck = resolve);
    await page.route('**/api/voice/providers/myvoice/status', async route => {
      serviceChecks++;
      if (serviceChecks === 3) await pendingServiceCheck;
      await route.fulfill(serviceChecks === 1 ? { status: 503, json: { detail: 'Synthetic MyVoice service is absent.' } }
        : { json: { connected: true, ready: true, voice: { id: selectedVoice, name: voiceName },
          engines: [{ id: 'indextts', ready: true }], profiles: [{ label: 'Calm <img src=x onerror=alert(1)>' }] } });
    });
    await page.locator('#check-myvoice-service-btn').click();
    await page.locator('#myvoice-service-status').filter({ hasText: 'Synthetic MyVoice service is absent' }).waitFor();
    await page.locator('#check-myvoice-service-btn').click();
    await page.locator('#myvoice-service-status').filter({ hasText: voiceName }).waitFor();
    assert.equal(await page.locator('#myvoice-service-status img, #myvoice-service-details img').count(), 0, 'Service diagnostics must render as text');
    const serviceRequest = page.waitForRequest('**/api/voice/providers/myvoice/status');
    await page.locator('#check-myvoice-service-btn').click();
    await serviceRequest;
    await page.locator('#myvoice-directory').fill('C:\\changed-during-service-check');
    releaseServiceCheck();
    await page.locator('#myvoice-service-status').filter({ hasText: 'Settings changed during the check' }).waitFor();
    assert.equal(await page.locator('#myvoice-service-details li').count(), 0);
    await page.locator('#myvoice-directory').fill(savedMyVoiceDirectory);
    await page.unroute('**/api/voice/providers/myvoice/status');
    await page.locator('#openai-key-input').fill('sk-proj-browser-fake-only');
    await page.locator('#check-openai-btn').click();
    await page.locator('#openai-check-status').filter({ hasText: 'Save AI settings' }).waitFor();
    await page.locator('#openai-model-setting').fill('gpt-6-luna');
    await page.locator('#save-ai-settings-btn').click();
    await page.waitForFunction(() => document.querySelector('#openai-key-input').value === '');
    await page.locator('#ai-provider-select').selectOption('openai');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#openai-key-input').placeholder.includes('Saved securely'));
    assert.equal(await page.locator('#ai-provider-select').inputValue(), 'openai');
    assert.equal(await page.locator('#openai-model-setting').inputValue(), 'gpt-6-luna');
    assert.equal(await page.locator('#openai-key-input').inputValue(), '');
    assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('sk-proj-browser-fake-only')), false);
    // Keep the rest of this rendering regression entirely local.
    await page.locator('.settings-panel > summary').click();
    await page.locator('#clear-saved-keys').check();
    await page.locator('#save-ai-settings-btn').click();
    await page.locator('#ai-provider-status').filter({ hasText: 'OpenAI key not set' }).waitFor();
    await page.locator('#ai-provider-select').selectOption('local');
    await page.locator('[name="artist"]').fill('Browser Regression Artist');
    await page.locator('[name="artwork_title"]').fill('Synthetic artwork');
    await page.locator('[name="image_rights_confirmed"]').check();
    await page.locator('#project-form button[type="submit"]').click();
    await page.locator('#workspace').waitFor({ state: 'visible' });
    const id = await page.evaluate(() => state.project.id);
    const folder = path.join(data, 'projects', id);
    const image = await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#548c94'; ctx.fillRect(0, 0, 640, 480); ctx.fillStyle = '#dc9b58'; ctx.fillRect(200, 100, 240, 280);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    fs.writeFileSync(path.join(folder, 'image.png'), Buffer.from(image, 'base64'));
    fs.writeFileSync(path.join(folder, 'audio.wav'), audio());
    const project = JSON.parse(fs.readFileSync(path.join(folder, 'project.json')));
    project.image_filename = 'image.png'; project.audio_filename = 'audio.wav'; project.audio_duration = 1;
    project.research = { sources: [] }; project.analysis = { result: { image_dimensions: { width: 640, height: 480 }, regions: [{ id: 'figure', label: 'Synthetic rectangle', x: .3, y: .2, width: .4, height: .6, anchor_x: .5, anchor_y: .5, kind: 'object', keywords: ['rectangle'] }] } };
    project.package = { script: 'This approved narration describes a synthetic image used for browser testing.', status: 'editor_approved', visual_beats: [{ start_seconds: 0, end_seconds: 1, x: .5, y: .5, zoom: 1.5, edit_instruction: 'slow_push' }], metadata: {} };
    project.captions = { filename: 'captions.srt', words: [], cues: [{ start: .05, end: .9, text: 'Original caption' }] };
    fs.writeFileSync(path.join(folder, 'captions.srt'), '1\n00:00:00,050 --> 00:00:00,900\nOriginal caption\n');
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify(project));
    await page.reload();
    await page.locator('#script-editor').waitFor();
    const manualPhrase = await page.evaluate(() => {
      const timeline = captionLayout.buildCaptionTimeline({ cues: [{ start: 0, end: 5, text: 'A long manually edited subtitle should appear as several compact complete phrases.' }], width: 1080, height: 1920, size: 'xlarge' });
      return { count: timeline.length, lengths: timeline.map((phrase) => phrase.words.length), lines: timeline.map((phrase) => phrase.lines.length) };
    });
    assert.ok(manualPhrase.count > 1 && manualPhrase.lengths.every((length) => length <= 3) && manualPhrase.lines.every((length) => length <= 2));
    assert.equal(await page.locator('#camera-advanced').getAttribute('open'), null);
    await page.locator('#camera-advanced summary').click();
    assert.equal(await page.locator('#camera-pacing').inputValue(), 'detailed');
    await page.locator('#regenerate-camera-btn').click();
    await page.waitForFunction(() => Boolean(state.project.camera_plan_previous));
    assert.equal(await page.locator('#script-editor').inputValue(), project.package.script);
    assert.equal(await page.evaluate(() => state.project.captions.cues[0].text), 'Original caption');
    await page.locator('#restore-camera-btn').click();
    await page.waitForFunction(() => state.project.editing_report === null);
    assert.deepEqual(await page.evaluate(() => state.project.package.visual_beats), project.package.visual_beats);
    const edited = 'This edited narration must survive file uploads, refreshes and export approval.';
    await page.locator('#script-editor').fill(edited);
    await page.waitForFunction(() => document.querySelector('#draft-status').textContent.includes('Recovery copy saved'));
    await page.evaluate(() => drafts.pending);
    await page.locator('#music-input').setInputFiles({ name: 'music.wav', mimeType: 'audio/wav', buffer: audio() });
    await page.waitForFunction(() => Boolean(state.project?.music_filename));
    assert.equal(await page.locator('#script-editor').inputValue(), edited);
    await page.reload();
    await page.locator('#script-editor').waitFor();
    assert.equal(await page.locator('#script-editor').inputValue(), edited);
    // A new desktop port has a fresh browser origin. Recovery must also live
    // with the project, independently of the browser's local storage.
    await page.evaluate(async () => { await drafts.pending; localStorage.clear(); });
    await page.reload();
    await page.locator('#script-editor').waitFor();
    assert.equal(await page.locator('#script-editor').inputValue(), edited);
    const publishingCopy = {
      title: 'A small gesture changes the whole scene',
      title_alternatives: ['What the hand reveals about this painting', 'Synthetic artwork: a closer look'],
      description: 'A single gesture connects the figures in this scene. Follow the hand, the face and the surrounding details to see how the painting builds its story.\n\nSynthetic artwork by Browser Regression Artist.',
      hashtags: ['ArtHistory', 'Painting', 'VisualStorytelling', 'ArtDetails'],
    };
    const beforePublishing = JSON.parse(fs.readFileSync(path.join(folder, 'project.json')));
    await page.route(`**/api/projects/${id}/metadata/suggestions`, (route) => route.fulfill({ json: { metadata: publishingCopy } }));
    await page.locator('#regenerate-metadata').click();
    await page.locator('#title-options button').nth(1).waitFor();
    await page.locator('#title-options button').nth(1).click();
    assert.equal(await page.locator('#meta-title').inputValue(), publishingCopy.title_alternatives[0]);
    assert.equal(await page.locator('#script-editor').inputValue(), edited);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, 'project.json'))), beforePublishing, 'Suggestions must not commit publishing or script edits');
    await page.evaluate(async () => { drafts.flush(); await drafts.pending; });
    await page.reload();
    await page.locator('#meta-title').waitFor();
    assert.equal(await page.locator('#meta-title').inputValue(), publishingCopy.title_alternatives[0]);
    assert.equal(await page.locator('#script-editor').inputValue(), edited);
    await page.locator('#save-metadata').click();
    await page.waitForFunction(() => !drafts.dirty.has('metadata'));
    const afterPublishing = JSON.parse(fs.readFileSync(path.join(folder, 'project.json')));
    assert.equal(afterPublishing.package.script, beforePublishing.package.script, 'Saving publishing copy must not approve unsaved narration');
    assert.deepEqual(afterPublishing.package.visual_beats, beforePublishing.package.visual_beats);
    assert.deepEqual(afterPublishing.captions, beforePublishing.captions);
    assert.equal(await page.locator('#script-editor').inputValue(), edited);
    assert.equal(await page.evaluate(() => drafts.dirty.has('package')), true);
    fs.mkdirSync(path.join(root, '.engine-test'), { recursive: true });
    await page.locator('.publishing-panel').screenshot({ path: path.join(root, '.engine-test', 'publishing-copy.png') });
    await page.locator('#save-package').click();
    await page.waitForFunction(() => !drafts.dirty.has('package'));
    const approved = JSON.parse(fs.readFileSync(path.join(folder, 'project.json')));
    assert.equal(approved.package.script, edited);
    assert.equal(approved.package.status, 'editor_approved');
    // Editing both script and captions in the same session must keep the
    // manually corrected captions after script approval invalidates old timing.
    await page.evaluate(async () => {
      setProject(await api(`/api/projects/${state.project.id}/captions`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ srt_content: '1\n00:00:00,050 --> 00:00:00,900\nRestored caption\n' }) }));
    });
    await page.locator('#script-editor').fill(edited + ' An additional approved sentence.');
    await page.locator('#srt-editor').fill('1\n00:00:00,050 --> 00:00:00,900\nSIMULTANEOUS_CORRECTION\n');
    await page.locator('#render-profile').selectOption('preview');
    await page.locator('#burn-captions').check();
    await page.locator('.presentation-settings > summary').click();
    await page.locator('[data-field="ending-mode"]').selectOption('none');
    await page.locator('.presentation-settings [data-action="save"]').click();
    await page.waitForFunction(() => state.project?.presentation?.ending?.mode === 'none');
    await page.locator('#render-button').click();
    await page.waitForFunction(() => Boolean(state.project?.render?.validated), null, { timeout: 45000 });
    const rendered = JSON.parse(fs.readFileSync(path.join(folder, 'project.json')));
    assert.equal(rendered.render.resolution, '540x960');
    assert.equal(rendered.render.outro_seconds, 0);
    assert.equal(rendered.render.music_used, true);
    assert.ok(fs.readFileSync(path.join(folder, 'captions.ass'), 'utf8').includes('SIMULTANEOUS_CORRECTION'));
    assert.equal(await page.locator('#render-profile').inputValue(), 'preview');
    await page.locator('video.video-preview').evaluate((video) => new Promise((resolve, reject) => {
      if (video.readyState >= 1) return resolve();
      const timer = setTimeout(() => reject(new Error('Exported video did not load in the browser')), 10000);
      video.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve(); }, { once: true });
      video.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Exported video failed to load')); }, { once: true });
      video.load();
    }));
    assert.equal(await page.locator('video.video-preview').evaluate((video) => video.videoWidth), 540);
    await page.locator('.visual-effects-editor summary').click();
    await page.locator('#add-spotlight-effect').click();
    const effectRowLocator = page.locator('#effect-list .effect-row');
    await effectRowLocator.waitFor();
    assert.equal(await effectRowLocator.locator('[data-effect-field="snap_camera"]').isChecked(), false);
    assert.equal(await effectRowLocator.locator('[data-effect-field="fade_seconds"]').inputValue(), '0.45');
    const cameraBeforeMask = await page.evaluate(() => [...document.querySelectorAll('.beat-row')].map((row) => readBeatRow(row, getCameraTimelineDuration())));
    await effectRowLocator.locator('[data-effect-field="region_id"]').selectOption('figure');
    await effectRowLocator.locator('.build-effect-mask').click();
    await page.waitForFunction(() => {
      const row = document.querySelector('.effect-row');
      return row?.dataset.maskFilename && row.dataset.maskDirty === 'false';
    }, null, { timeout: 20000 });
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.beat-row')].map((row) => readBeatRow(row, getCameraTimelineDuration()))), cameraBeforeMask);
    const firstMask = await effectRowLocator.getAttribute('data-mask-filename');
    const selectionCanvas = effectRowLocator.locator('.effect-selection-canvas');
    await page.waitForFunction(() => document.querySelector('.effect-selection-canvas').width > 0);
    const canvasGeometry = await selectionCanvas.evaluate((canvas) => ({ width: canvas.width, height: canvas.height, rect: { width: canvas.getBoundingClientRect().width, height: canvas.getBoundingClientRect().height } }));
    assert.ok(Math.abs(canvasGeometry.rect.width / canvasGeometry.rect.height - canvasGeometry.width / canvasGeometry.height) < .001, 'Object-selection canvas must preserve artwork aspect for precise clicks');
    await effectRowLocator.locator('.positive-point').click();
    const selectionBounds = await selectionCanvas.boundingBox();
    await selectionCanvas.click({ position: { x: selectionBounds.width / 2, y: selectionBounds.height / 2 } });
    assert.equal(await effectRowLocator.getAttribute('data-mask-dirty'), 'true');
    assert.equal(await effectRowLocator.getAttribute('data-mask-filename'), firstMask, 'Pending corrections preserve previous accepted mask');
    const point = await page.evaluate(() => JSON.parse(document.querySelector('.effect-row').dataset.positivePoints).at(-1));
    assert.ok(Math.abs(point.x - .5) < .01 && Math.abs(point.y - .5) < .01);
    await effectRowLocator.locator('.build-effect-mask').click();
    await page.waitForFunction((old) => {
      const row = document.querySelector('.effect-row');
      return row?.dataset.maskFilename !== old && row.dataset.maskDirty === 'false';
    }, firstMask, { timeout: 20000 });
    await effectRowLocator.locator('.effect-preset').selectOption('gentle');
    assert.equal(await effectRowLocator.locator('[data-effect-field="fade_seconds"]').inputValue(), '0.55');
    await effectRowLocator.locator('[data-effect-field="background_grayscale"]').evaluate((input) => { input.value = '0'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    await effectRowLocator.locator('[data-effect-field="edge_feather"]').evaluate((input) => { input.value = '0'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    const zeroValues = await page.evaluate(() => readEffectRow(document.querySelector('.effect-row')));
    assert.equal(zeroValues.background_saturation, 1);
    assert.equal(zeroValues.edge_feather, 0);
    await effectRowLocator.locator('.effect-preset').selectOption('balanced');
    await effectRowLocator.locator('.effect-compare-original').click();
    assert.equal(await effectRowLocator.locator('.effect-compare-original').getAttribute('aria-pressed'), 'true');
    await effectRowLocator.locator('.effect-compare-original').click();
    await page.locator('#save-package').click();
    await page.waitForFunction(() => !drafts.dirty.has('package'));
    assert.equal(await page.evaluate(() => state.project.package.visual_effects.length), 1);
    await page.locator('.visual-effects-editor').evaluate((panel) => { panel.open = true; });
    const effectsPlanUrl = `**/api/projects/${id}/effects/plan`;
    await page.route(effectsPlanUrl, async (route) => {
      const current = await page.evaluate(() => state.project);
      const effect = current.package.visual_effects[0];
      current.package.visual_effects = [{ ...effect, origin: 'ai', object_label: 'Warm center of the rectangle', narration_excerpt: 'Original caption', reason: 'Emphasize the spoken rectangle.', ai_review: { accepted: true, reason: 'Clean selection.', provider: 'openai', model: 'mock-only' } }];
      current.effects_report = { status: 'complete', planned: 1, accepted: 1, skipped: [], message: 'One reviewed color accent is ready.' };
      current.editing_settings.visual_effects_mode = 'auto';
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(current) });
    });
    await page.locator('#plan-ai-effects').click();
    await page.locator('#ai-effects-report').filter({ hasText: '1 AI color accent ready' }).waitFor();
    assert.equal(await effectRowLocator.getAttribute('data-origin'), 'ai');
    assert.equal(await page.locator('.beat-effect-accents').first().isVisible(), false); // Advanced camera panel starts closed.
    await page.locator('#camera-advanced').evaluate((panel) => { panel.open = true; });
    assert.ok((await page.locator('.beat-effect-accents').first().textContent()).includes('Warm center of the rectangle'));
    await effectRowLocator.locator('.effect-compare-original').click();
    assert.equal(await effectRowLocator.getAttribute('data-origin'), 'ai', 'Previewing the original must not take ownership away from AI');
    await effectRowLocator.locator('.effect-preset').selectOption('gentle');
    const manuallyEditedAI = await page.evaluate(() => readEffectRow(document.querySelector('.effect-row')));
    assert.equal(manuallyEditedAI.origin, 'manual');
    assert.equal(manuallyEditedAI.object_label, 'Warm center of the rectangle', 'A specific AI detail must keep its label when the parent region has a broader name');
    assert.equal(manuallyEditedAI.ai_review, null, 'The old AI review cannot certify a manual revision');
    await page.unroute(effectsPlanUrl);
    await page.locator('#ai-visual-effects-mode').selectOption('off');
    await page.locator('#regenerate-camera-btn').filter({ hasText: 'Plan camera only' }).waitFor();
    await page.locator('#save-package').click();
    await page.waitForFunction(() => !drafts.dirty.has('package'));
    assert.equal(await page.locator('#ai-visual-effects-mode').inputValue(), 'off');
    await page.locator('.visual-effects-editor').evaluate((panel) => { panel.open = true; });
    const effectsScreenshot = path.join(root, '.engine-test', 'visual-effects-editor.png');
    await page.locator('.visual-effects-editor').screenshot({ path: effectsScreenshot });
    await page.setViewportSize({ width: 900, height: 1000 });
    const overflowing = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((element) => {
      const bounds = element.getBoundingClientRect(); return bounds.width && bounds.right > innerWidth + 1;
    }).map((element) => ({ tag: element.tagName, id: element.id, className: element.className, right: Math.round(element.getBoundingClientRect().right) })).slice(0, 15));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, JSON.stringify(overflowing));
    await effectRowLocator.locator('.remove-effect').click();
    assert.equal(await page.evaluate(() => previewEffects().length), 0, 'Removing the last effect must not resurrect saved spotlights');
    await page.locator('#save-package').click();
    await page.waitForFunction(() => !drafts.dirty.has('package'));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => {
      const project = structuredClone(state.project);
      project.caption_alignment_warning = 'GPU transcription failed; speech alignment used the CPU.';
      project.captions.device = 'cpu'; project.captions.low_confidence_words = 2;
      project.captions.words = [{ word: 'turned', start: .3, end: .4, confidence: .33 }, { word: 'the', start: .6, end: .7, confidence: .02 }];
      renderOutput(project);
    });
    assert.match(await page.locator('.processing-info').innerText(), /completed on the CPU/);
    assert.equal(await page.locator('.alignment-word').count(), 2);
    assert.match(await page.locator('.alignment-word').first().innerText(), /turned.*0.30/);
    await page.locator('.alignment-word').first().click();
    await page.locator('#audio-preview').evaluate((audio) => audio.pause());
    assert.ok(await page.locator('#audio-preview').evaluate((audio) => audio.currentTime >= .04 && audio.currentTime < .3));
    // The voice flow uses a local fake service. No speech engine or GPU is
    // started; adoption remains an explicit action after audition begins.
    const approvedVoiceProject = await page.evaluate(() => structuredClone(state.project));
    const approvedVoiceScript = approvedVoiceProject.package.script;
    const voiceRoute = `**/api/projects/${id}/voice/**`;
    const voicePlanId = '11111111-1111-4111-8111-111111111111';
    const voiceTakeId = '22222222-2222-4222-8222-222222222222';
    const priorTakeId = '33333333-3333-4333-8333-333333333333';
    const safeVoiceLabel = '<img src=x onerror=alert(1)> Joseff';
    const priorVoiceTake = { take_id: priorTakeId, operation_id: '44444444-4444-4444-8444-444444444444', job_id: '55555555-5555-4555-8555-555555555555', duration_seconds: 1, sha256: 'b'.repeat(64), voice_name: 'Earlier Joseff', audio_url: `/api/projects/${id}/voice/takes/${priorTakeId}/audio` };
    let voicePlan = null, voiceOperation = null, voiceTakes = [priorVoiceTake], voicePolls = 0;
    const voiceSubmits = [], voiceAdoptions = [];
    let voicePlansPrepared = 0, voiceAudioPrepared = 0, voiceCancellationRequests = 0;
    let refuseNextVoiceSubmit = true;
    let voiceCancelScenario = false, voiceCancelPolls = 0, refuseNextVoiceCancel = false;
    const voiceEventInstance = '77777777-7777-4777-8777-777777777777';
    const voiceEvent = (seq, phase) => ({ seq, phase, job_id: voiceOperation.job.id, instance_id: voiceEventInstance,
      progress: null, created_at: new Date().toISOString(), completed_passages: 0, total_passages: 2 });
    let deferredVoiceState = null, releaseDeferredVoiceState;
    await page.route(voiceRoute, async route => {
      const request = route.request(), pathname = new URL(request.url()).pathname;
      if (pathname.endsWith('/state')) {
        const result = { operation: voiceOperation, plan: voicePlan, takes: voiceTakes };
        if (deferredVoiceState) await deferredVoiceState;
        try { return await route.fulfill({ json: result }); } catch { return; } // A project switch may have aborted this read.
      }
      if (pathname.endsWith('/plan')) {
        voicePlansPrepared++;
        const options = request.postDataJSON();
        assert.deepEqual(Object.keys(options).sort(), options.mode === 'narrative' ? ['engine', 'intensity', 'mode', 'overrides', 'pause_ms', 'profile_id', 'speed'] : ['engine', 'mode']);
        if (options.mode === 'narrative') { assert.equal(options.intensity, 'calm'); assert.equal(options.speed, 1); assert.equal(options.pause_ms, 200); }
        const nativeMode = options.mode === 'narrative' ? 'manual' : options.mode;
        voicePlan = { plan_id: voicePlanId, project_id: id, script_sha256: createHash('sha256').update(approvedVoiceScript).digest('hex'), engine: options.engine,
          planning_mode: options.mode,
          plan: { version: 2, mode: nativeMode, engine: options.engine, source: nativeMode === 'manual' ? 'manual' : 'rules', note: '',
            paragraphs: [{ id: 'p1', text: approvedVoiceScript, preset: 'index_calm', engine: 'indextts', voice_id: selectedVoice, speed: 1, seed: 11, reason: '<img src=x onerror=alert(1)> Keep the narrator calm.' }] } };
        return route.fulfill({ json: voicePlan });
      }
      if (pathname.endsWith('/jobs') && request.method() === 'POST') {
        const submitted = request.postDataJSON();
        const savedIntent = await page.evaluate(projectId => JSON.parse(localStorage.getItem(`art-story-myvoice-operation:${projectId}`)), id);
        assert.deepEqual(savedIntent, submitted, 'The browser must persist its operation identity before sending');
        if (refuseNextVoiceSubmit) {
          refuseNextVoiceSubmit = false;
          return route.fulfill({ status: 503, json: { code: 'service_absent', detail: 'Synthetic preflight refusal before a voice operation exists.' } });
        }
        voiceSubmits.push(submitted);
        voiceOperation = { operation_id: submitted.operation_id, plan_id: submitted.plan_id, project_id: id, status: 'queued', stale: false, waiting_stopped: false,
          job: { id: '66666666-6666-4666-8666-666666666666', status: 'queued', text: approvedVoiceScript } };
        voicePolls = 0;
        return route.fulfill({ status: 202, json: voiceOperation });
      }
      if (pathname.endsWith('/prepare-audio')) {
        voiceAudioPrepared++;
        const take = { take_id: voiceTakeId, operation_id: voiceOperation.operation_id, job_id: voiceOperation.job.id, duration_seconds: 1,
          sha256: 'a'.repeat(64), voice_name: safeVoiceLabel, audio_url: `/api/projects/${id}/voice/takes/${voiceTakeId}/audio` };
        voiceTakes = [take, priorVoiceTake];
        return route.fulfill({ json: { take } });
      }
      if (/\/voice\/takes\/[a-f0-9-]+\/audio$/.test(pathname)) return route.fulfill({ contentType: 'audio/wav', body: audio() });
      if (pathname.endsWith('/adopt')) {
        assert.deepEqual(request.postDataJSON(), { auditioned: true });
        const takeId = pathname.split('/').at(-2);
        voiceAdoptions.push(takeId);
        const selected = voiceTakes.find(take => take.take_id === takeId);
        voiceTakes = voiceTakes.map(take => ({ ...take, adopted: take.take_id === takeId }));
        const adopted = structuredClone(approvedVoiceProject);
        adopted.audio_filename = `voice-take-${takeId}.wav`; adopted.audio_duration = 1;
        adopted.files.audio = selected.audio_url; adopted.voice_take_id = takeId;
        adopted.captions = null; adopted.render = null; adopted.revision += voiceAdoptions.length;
        return route.fulfill({ json: { project: adopted, take: selected } });
      }
      if (pathname.endsWith('/stop-waiting')) {
        assert.deepEqual(request.postDataJSON(), { acknowledge_continues: true });
        voiceOperation = { ...voiceOperation, waiting_stopped: true };
        return route.fulfill({ json: voiceOperation });
      }
      if (pathname.endsWith('/cancel')) {
        voiceCancellationRequests++;
        assert.deepEqual(request.postDataJSON(), {});
        if (refuseNextVoiceCancel) {
          refuseNextVoiceCancel = false;
          return route.fulfill({ status: 503, json: { ...voiceOperation, code: 'service_absent', detail: 'Synthetic cancellation acknowledgement was lost.' } });
        }
        voiceOperation = { ...voiceOperation, status: 'cancel_requested', waiting_stopped: false,
          job: { ...voiceOperation.job, status: 'cancel_requested', event_sequence: 2, events: [voiceEvent(1, 'queued'), voiceEvent(2, 'cancel_requested')] } };
        return route.fulfill({ json: voiceOperation });
      }
      if (/\/voice\/jobs\/[a-f0-9-]+$/.test(pathname) && request.method() === 'GET') {
        if (voiceCancelScenario) {
          if (voiceOperation.status === 'cancel_requested' && ++voiceCancelPolls >= 2) voiceOperation = {
            ...voiceOperation, status: 'cancelled', job: { ...voiceOperation.job, status: 'cancelled', event_sequence: 3,
              events: [...voiceOperation.job.events, voiceEvent(3, 'cancelled')] },
          };
          return route.fulfill({ json: voiceOperation });
        }
        voicePolls++;
        const status = voicePolls < 2 ? 'running' : 'completed';
        voiceOperation = { ...voiceOperation, status, job: { ...voiceOperation.job, status } };
        return route.fulfill({ json: voiceOperation });
      }
      return route.fulfill({ status: 404, json: { detail: 'Unexpected synthetic voice route.' } });
    });
    await page.locator('#voice-refresh-btn').click();
    await page.waitForFunction(() => !localVoice.busy && localVoice.takes.length === 1);
    const beforeVoiceDisk = fs.readFileSync(path.join(folder, 'project.json'));
    const beforeVoiceAudio = fs.readFileSync(path.join(folder, 'audio.wav'));
    await page.locator('#script-editor').fill(approvedVoiceScript + ' Unapproved voice change.');
    assert.equal(await page.locator('#voice-plan-btn').isDisabled(), true);
    assert.equal(await page.locator('#voice-generate-btn').isDisabled(), true);
    assert.match(await page.locator('#voice-script-status').innerText(), /unsaved changes/);
    await page.locator('#script-editor').fill(approvedVoiceScript);
    await page.locator('#voice-plan-btn').click();
    await page.waitForFunction(() => !localVoice.busy && Boolean(localVoice.plan));
    assert.equal(voicePlansPrepared, 1);
    assert.equal(voiceSubmits.length, 0, 'Preparing a plan must not synthesize');
    await page.locator('#voice-plan-details summary').click();
    assert.equal(await page.locator('#voice-plan-passages img').count(), 0);
    await page.locator('#voice-generate-btn').click();
    await page.locator('#voice-operation-status').filter({ hasText: 'Synthetic preflight refusal' }).waitFor();
    await page.waitForFunction(() => !localVoice.busy);
    assert.equal(await page.evaluate(() => localVoice.operation.status), 'failed');
    assert.equal(await page.locator('#voice-generate-btn').isEnabled(), true, 'A definite refusal before persistence must not leave an unknown operation blocking new requests');
    assert.equal(await page.evaluate(projectId => localStorage.getItem(`art-story-myvoice-operation:${projectId}`), id), null);
    await page.locator('#voice-generate-btn').click();
    await page.locator('#voice-operation-status').filter({ hasText: 'Queued in MyVoice' }).waitFor();
    assert.equal(voiceSubmits.length, 1);
    assert.equal(voicePlansPrepared, 1, 'Generation must reuse the unchanged prepared plan');
    // A reload restores and polls the operation, with no automatic submit.
    await page.reload();
    await page.locator('#voice-take-review').waitFor({ state: 'visible' });
    await page.waitForFunction(() => localVoice.takes.length === 2 && !localVoice.busy, null, { timeout: 15000 });
    assert.equal(voiceSubmits.length, 1);
    assert.equal(voiceAudioPrepared, 1);
    assert.equal(await page.evaluate(projectId => localStorage.getItem(`art-story-myvoice-operation:${projectId}`), id), null, 'A known server job supersedes the local uncertain-submit fallback');
    assert.equal(voiceAdoptions.length, 0, 'Preparing the completed WAV must not adopt it');
    assert.equal(await page.locator('#voice-adopt-btn').isDisabled(), true);
    assert.equal(await page.locator('#voice-take-info img, #voice-take-select img').count(), 0);
    assert.match(await page.locator('#voice-take-info').innerText(), /<img src=x/);
    assert.deepEqual(fs.readFileSync(path.join(folder, 'project.json')), beforeVoiceDisk, 'Voice preparation cannot approve or replace project data');
    assert.deepEqual(fs.readFileSync(path.join(folder, 'audio.wav')), beforeVoiceAudio);
    const auditionPublishingDraft = 'An unsaved publishing description must survive choosing a voice take.';
    await page.locator('#meta-description').fill(auditionPublishingDraft);
    await page.locator('#voice-take-preview').evaluate(async player => { await player.play(); player.pause(); });
    await page.locator('#voice-adopt-btn').click();
    await page.waitForFunction(() => !localVoice.busy && state.project.voice_take_id === '22222222-2222-4222-8222-222222222222');
    assert.equal(voiceAdoptions.length, 1);
    assert.equal(await page.evaluate(() => state.project.package.script), approvedVoiceScript);
    assert.equal(await page.locator('#meta-description').inputValue(), auditionPublishingDraft, 'Adopting audio must preserve independent publishing drafts');
    await page.locator('#voice-take-select').selectOption(priorTakeId);
    assert.equal(await page.locator('#voice-adopt-btn').isDisabled(), true);
    await page.locator('#voice-take-preview').evaluate(async player => { await player.play(); player.pause(); });
    await page.locator('#voice-adopt-btn').click();
    await page.waitForFunction(() => !localVoice.busy && state.project.voice_take_id === '33333333-3333-4333-8333-333333333333');
    assert.deepEqual(voiceAdoptions, [voiceTakeId, priorTakeId]);
    // An ambiguous request keeps its identity and distinguishes stopping the
    // wait from cancelling a synthesis already accepted by MyVoice.
    voiceOperation = { ...voiceOperation, status: 'submission_unknown', job: undefined, waiting_stopped: false };
    await page.locator('#voice-refresh-btn').click();
    await page.locator('#voice-retry-btn').waitFor({ state: 'visible' });
    await page.waitForFunction(() => !localVoice.busy);
    await page.locator('#voice-retry-btn').click();
    await page.locator('#voice-operation-status').filter({ hasText: 'Queued in MyVoice' }).waitFor();
    assert.deepEqual(voiceSubmits[1], voiceSubmits[0], 'Ambiguous retry must preserve both operation_id and plan_id');
    await page.locator('#voice-stop-waiting-btn').click();
    await page.locator('#voice-operation-status').filter({ hasText: 'synthesis was not cancelled' }).waitFor();
    assert.equal(voiceCancellationRequests, 0);
    assert.equal(voiceOperation.status, 'queued');
    assert.equal(voiceOperation.waiting_stopped, true);
    // Native cancellation is a separate command. A failed acknowledgement
    // cannot claim cancellation, and requested is not a terminal state.
    voiceCancelScenario = true; refuseNextVoiceCancel = true;
    voiceOperation = { ...voiceOperation, status: 'queued', waiting_stopped: false,
      job: { ...voiceOperation.job, status: 'queued', event_sequence: 1, events: [voiceEvent(1, 'queued')] } };
    await page.locator('#voice-refresh-btn').click();
    await page.waitForFunction(() => !localVoice.busy);
    await page.locator('#voice-event-status').filter({ hasText: '0/2 passages completed' }).waitFor();
    const adoptedBeforeCancel = await page.evaluate(() => state.project.voice_take_id);
    await page.locator('#voice-cancel-btn').click();
    await page.locator('#voice-operation-status').filter({ hasText: 'Cancellation is not confirmed' }).waitFor();
    assert.equal(await page.evaluate(() => localVoice.operation.status), 'queued');
    assert.equal(await page.evaluate(() => state.project.voice_take_id), adoptedBeforeCancel);
    await page.locator('#voice-cancel-btn').click();
    await page.locator('#voice-operation-status').filter({ hasText: 'Cancellation requested' }).waitFor();
    assert.equal(await page.locator('#voice-cancel-btn').isDisabled(), true);
    assert.equal(await page.locator('#voice-generate-btn').isDisabled(), true);
    await page.evaluate(() => {
      const current = structuredClone(localVoice.operation);
      assignVoiceOperation({ ...current, status: 'running', job: { ...current.job, status: 'running', event_sequence: 1, events: current.job.events.slice(0, 1) } });
      renderLocalVoice();
    });
    assert.equal(await page.evaluate(() => localVoice.operation.status), 'cancel_requested', 'An older status response cannot undo a newer cancellation request');
    await page.locator('#voice-operation-status').filter({ hasText: 'confirmed that synthesis was cancelled' }).waitFor({ timeout: 10000 });
    assert.equal(voiceCancellationRequests, 2);
    assert.equal(voiceAudioPrepared, 1, 'Cancelled speech must not prepare or adopt an audio result');
    assert.deepEqual(voiceAdoptions, [voiceTakeId, priorTakeId]);
    assert.equal(await page.evaluate(() => state.project.voice_take_id), adoptedBeforeCancel);
    assert.deepEqual(fs.readFileSync(path.join(folder, 'audio.wav')), beforeVoiceAudio);
    // A late read from the previous project must not repopulate the new form.
    deferredVoiceState = new Promise(resolve => releaseDeferredVoiceState = resolve);
    const oldVoiceRead = page.waitForRequest(`**/api/projects/${id}/voice/state`);
    await page.evaluate(() => { void bindLocalVoice(state.project); });
    await oldVoiceRead;
    await page.locator('#workspace-new-btn').click();
    deferredVoiceState = null; releaseDeferredVoiceState();
    await page.waitForFunction(() => state.project === null && localVoice.projectId === null && localVoice.takes.length === 0);
    assert.equal(await page.locator('#voice-take-review').isVisible(), false);
    await page.evaluate(async projectId => { setProject(await api(`/api/projects/${projectId}`)); }, id);
    await page.waitForFunction(() => !localVoice.busy);
    await page.unroute(voiceRoute);
    assert.deepEqual(errors, []);
    const screenshot = path.join(root, '.engine-test', 'studio-browser.png');
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot, fullPage: true });
    await page.setViewportSize({ width: 1100, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    console.log('PASS: project creation, draft recovery across upload/reload, script approval, real preview export with music, persistent output choices, no browser errors or desktop overflow.');
  } finally {
    if (browser) await browser.close();
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else server.kill();
    await new Promise((resolve) => server.exitCode !== null ? resolve() : server.once('exit', resolve));
    // This is the exact temporary directory created above, outside user projects.
    assert.equal(fs.realpathSync(path.dirname(data)), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(data).startsWith('studio-browser-'));
    fs.rmSync(data, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
