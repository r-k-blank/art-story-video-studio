const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'app', 'static', 'experiments.js'));
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', request.url === '/experiments.js' ? 'text/javascript' : 'text/html');
    response.end(request.url === '/experiments.js' ? source : '<!doctype html><html><body><main id="host"></main></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      const { mountExperiments } = await import('/experiments.js');
      window.project = { id: 'a'.repeat(32) };
      window.data = title => ({ variants: [{ variant_id: 'variant-' + 'b'.repeat(24), title,
        created_at: '2026-11-01T00:00:00Z', render: { duration_seconds: 30 } }], observations: [],
        metrics: { raw_views: { label: 'Raw views' }, completion_rate: { label: 'Completion rate' } }, note: title });
      window.widget = mountExperiments(document.querySelector('#host'), { getProject: () => window.project,
        api: async route => route.includes('a'.repeat(32)) ? new Promise(resolve => { window.releaseOldProject = resolve; }) : window.data('<img src=x onerror=alert(1)> New project') });
      window.oldRefresh = window.widget.refresh();
    });
    await page.waitForFunction(() => !!window.releaseOldProject);
    await page.evaluate(async () => { window.project = { id: 'b'.repeat(32) }; await window.widget.refresh(); });
    await page.locator('[data-role="status"]').filter({ hasText: 'New project' }).waitFor();
    await page.evaluate(async () => { window.releaseOldProject(window.data('OLD PROJECT MUST NOT REPLACE THE NEW ONE')); await window.oldRefresh; });
    assert.equal(await page.locator('img').count(), 0, 'Imported titles must render as text');
    assert.ok(!(await page.locator('#host').innerText()).includes('OLD PROJECT MUST NOT'));
    assert.ok((await page.locator('#host').innerText()).includes('No platform observations have been imported'));
    await page.evaluate(async () => {
      window.project = null;
      await window.widget.refresh();
    });
    assert.equal(await page.locator('#host > section').isHidden(), true);
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.widget.destroy());
    assert.equal(await page.locator('#host > section').count(), 0);
    console.log('PASS: experiment widget ignores stale project responses, renders imports as text, shows honest empty state and cleans up.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
