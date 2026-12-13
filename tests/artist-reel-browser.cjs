const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

// One transparent pixel, so the painting thumbnails load without a server.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

async function main() {
  const files = { '/artist-reel.js': ['text/javascript', fs.readFileSync(path.join(__dirname, '..', 'app', 'static', 'artist-reel.js'))],
    '/styles.css': ['text/css', fs.readFileSync(path.join(__dirname, '..', 'app', 'static', 'styles.css'))] };
  const server = http.createServer((request, response) => {
    const url = request.url.split('?')[0];
    if (files[url]) { response.setHeader('Content-Type', files[url][0]); response.end(files[url][1]); return; }
    if (url.endsWith('.png') || url.endsWith('/image')) { response.setHeader('Content-Type', 'image/png'); response.end(PIXEL); return; }
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><main><section class="panel"><div id="host"></div></section></main></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      const { mountArtistReel } = await import('/artist-reel.js');
      const id = 'a'.repeat(32);
      const painting = (number, title) => ({ id: `p${number}`, title, year: number === 2 ? '1566' : null, added_at: '2026-12-13T10:00:00Z',
        image_url: `/api/projects/${id}/reel/paintings/p${number}/image?v=abc`, image_dimensions: { width: 600, height: 800 }, provider: 'openai',
        regions: [{ id: `p${number}:region-1`, label: 'Books' }], source: number === 2 ? { title: 'The Librarian (painting)', url: 'https://en.wikipedia.org/wiki/The_Librarian_(painting)' } : null });
      window.calls = []; window.saved = [];
      window.reelProject = (paintings, regionCount = 5) => ({ id, image_filename: 'image.png', files: { image: '/main.png' },
        reel: { limit: 4, main: { id: 'p1', title: 'Vertumnus', region_count: regionCount }, paintings } });
      window.project = window.reelProject([painting(2, 'The Librarian <img src=x onerror="window.injected=1">'), painting(3, 'A very long painting title that keeps going so the panel must wrap it instead of widening the page at all')]);
      window.paintingOf = painting;
      window.widget = mountArtistReel(document.querySelector('#host'), { getProject: () => window.project,
        api: async (url, options = {}) => { window.calls.push({ url, method: options.method || 'GET',
          fields: options.body instanceof FormData ? Object.fromEntries([...options.body.entries()].map(([key, value]) => [key, typeof value === 'string' ? value : value.name])) : null });
          return { ...window.project, revision: 9 }; },
        runBusy: (_button, _text, action) => action(), onSaved: project => window.saved.push(project.revision) });
      window.widget.refresh();
      document.querySelector('#artist-reel').open = true;
    });
    assert.equal(await page.locator('#artist-reel').isVisible(), true);
    assert.deepEqual(await page.locator('.reel-item').evaluateAll(items => items.map(item => item.dataset.painting)), ['p1', 'p2', 'p3']);
    assert.match(await page.locator('.reel-item[data-painting="p2"]').innerText(), /2\. The Librarian <img src=x onerror="window\.injected=1"> \(1566\)/);
    assert.equal(await page.evaluate(() => window.injected), undefined, 'titles render as text');
    assert.match(await page.locator('.reel-item[data-painting="p3"]').innerText(), /No article found/);
    assert.equal(await page.locator('.reel-item[data-painting="p1"] button').count(), 0, 'painting 1 is the project image and is not removed here');
    for (const width of [900, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => [...document.querySelectorAll('#host *')].filter(element => element.getBoundingClientRect().right > innerWidth + 1).map(element => element.className || element.tagName));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px: ${JSON.stringify(overflow)}`);
    }

    await page.locator('#reel-file').setInputFiles({ name: 'summer.png', mimeType: 'image/png', buffer: PIXEL });
    await page.locator('#reel-title').fill('Summer');
    await page.locator('#reel-year').fill('1563');
    await page.locator('#reel-rights').check();
    await page.locator('#reel-add').click();
    await page.waitForFunction(() => window.saved.length === 1);
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { url: `/api/projects/${'a'.repeat(32)}/reel/paintings`, method: 'POST',
      fields: { file: 'summer.png', title: 'Summer', year: '1563', rights_confirmed: 'true' } });
    assert.equal(await page.locator('#reel-title').inputValue(), '', 'the form is cleared after adding');

    await page.locator('[data-remove="p3"]').click();
    await page.waitForFunction(() => window.saved.length === 2);
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { url: `/api/projects/${'a'.repeat(32)}/reel/paintings/p3`, method: 'DELETE', fields: null });

    // Full reel, then a first painting that is not analyzed yet: nothing can be added.
    await page.evaluate(() => { window.project = window.reelProject([2, 3, 4].map(number => window.paintingOf(number, `Painting ${number}`))); window.widget.refresh(); });
    assert.equal(await page.locator('#reel-add').isDisabled(), true);
    assert.match(await page.locator('#artist-reel [data-role="status"]').innerText(), /at most 4 paintings/);
    await page.evaluate(() => { window.project = window.reelProject([], 0); window.widget.refresh(); });
    assert.equal(await page.locator('#reel-file').isDisabled(), true);
    assert.match(await page.locator('#artist-reel [data-role="status"]').innerText(), /Analyze painting 1 first/);
    assert.equal(await page.locator('#artist-reel [data-role="badge"]').innerText(), 'off');
    await page.evaluate(() => { window.project = null; window.widget.refresh(); });
    assert.equal(await page.locator('#artist-reel').isHidden(), true);
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.widget.destroy());
    assert.equal(await page.locator('#artist-reel').count(), 0);
    console.log('PASS: artist reel panel lists paintings as text, adds and removes through the API, refuses a full or unanalyzed reel and never widens the page at 900/1100 px.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
