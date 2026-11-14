const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'app', 'static', 'voice-direction.js'));
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', request.url === '/voice-direction.js' ? 'text/javascript' : 'text/html');
    response.end(request.url === '/voice-direction.js' ? source : '<!doctype html><html><body><main id="host"></main></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage(), errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      const { mountVoiceDirection } = await import('/voice-direction.js');
      window.project = { id: 'a'.repeat(32), package: { script: 'An old project.' } };
      window.voice = text => ({ plan: { plan_id: text, plan: { paragraphs: [{ id: 'p1', text, preset: 'index_calm', engine: 'indextts' }] } }, takes: [] });
      window.widget = mountVoiceDirection(document.querySelector('#host'), { getProject: () => window.project, api: async route => {
        if (route.includes('a'.repeat(32))) return new Promise(resolve => { (window.releases ||= []).push(() => resolve(route.endsWith('/state') ? window.voice('OLD PROJECT MUST NOT APPEAR') : { sessions: [] })); });
        return route.endsWith('/state') ? window.voice('<img src=x onerror=alert(1)> A painted hand.') : { sessions: [] };
      } });
      window.pending = window.widget.refresh();
    });
    await page.waitForFunction(() => window.releases?.length === 2);
    await page.evaluate(async () => { window.project = { id: 'b'.repeat(32), package: { script: '<img src=x onerror=alert(1)> A painted hand.' } }; await window.widget.refresh(); window.releases.forEach(release => release()); await window.pending; });
    assert.equal(await page.locator('img').count(), 0);
    assert.ok(!(await page.locator('#host').innerText()).includes('OLD PROJECT MUST NOT APPEAR'));
    await page.locator('details').evaluateAll(elements => elements.forEach(element => { element.open = true; }));
    assert.ok((await page.locator('#host').innerText()).includes('No human listening comparison'));
    await page.locator('details').first().evaluate(element => { element.open = true; });
    await page.locator('[data-role="passages"] select').selectOption('index_tense_subtle');
    assert.equal((await page.evaluate(() => window.widget.settings())).overrides[0].preset, 'index_tense_subtle');
    assert.equal(await page.evaluate(() => { window.project.package.script = 'Changed script.'; return window.widget.settings().overrides.length; }), 0);
    await page.evaluate(async () => { window.project = null; await window.widget.refresh(); });
    assert.equal(await page.locator('#host > section').isHidden(), true); assert.deepEqual(errors, []);
    await page.evaluate(() => window.widget.destroy()); assert.equal(await page.locator('#host > section').count(), 0);
    console.log('PASS: voice direction ignores stale responses, renders passage text safely, drops stale overrides and requires real human review.');
  } finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
