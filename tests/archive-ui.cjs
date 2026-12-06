// Browser checks against the real journey UI and IndexedDB. The Chrome
// messaging fixture isolates UI behavior from the background integration tests.
// Run with Playwright available; BROWSER_CHANNEL=chrome selects installed Chrome.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const root = path.resolve(__dirname, '..');
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/') { res.end('<!doctype html><title>Archive test origin</title>'); return; }
  const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  try {
    const body = await fs.readFile(file);
    res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream');
    res.end(body);
  } catch { res.writeHead(404).end(); }
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: process.env.BROWSER_CHANNEL || undefined });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const read = key => JSON.parse(localStorage.getItem('fixture:' + key) || 'null');
      const write = (key, value) => localStorage.setItem('fixture:' + key, JSON.stringify(value));
      if (!read('activeJourneyId')) write('activeJourneyId', 'project');
      window.__messages = read('messages') || [];
      window.__runtimeListeners = [];
      window.chrome = {
        storage: { local: {
          async get(keys) {
            const list = typeof keys === 'string' ? [keys] : keys;
            return Object.fromEntries(list.map(key => [key, read(key)]).filter(([, value]) => value !== null));
          },
          async set(values) { for (const [key, value] of Object.entries(values)) write(key, value); },
        } },
        tabs: { async getCurrent() { return null; } },
        runtime: {
          getURL: value => new URL('/extension/' + value, location.origin).href,
          onMessage: { addListener(listener) { window.__runtimeListeners.push(listener); } },
          async sendMessage(msg) {
            window.__messages.push(msg); write('messages', window.__messages);
            const db = await import('/extension/lib/db.js');
            const activeJourneyId = read('activeJourneyId');
            switch (msg.type) {
              case 'get-state': return { activeJourneyId, paused: false, journey: await db.get('journeys', activeJourneyId), counts: { nodes: 0, edges: 0 } };
              case 'tab-map': return { byNode: {}, activeNodeId: null };
              case 'list-suggestions': return { suggestions: [] };
              case 'ollama-status': return { ok: true, pending: 0, errored: 0, journeyJobs: {} };
              case 'archive-workspace': {
                const journey = await db.get('journeys', msg.journeyId);
                journey.archivedAt = Date.now(); journey.closingNote = msg.closingNote; journey.closingNoteAt = Date.now();
                await db.put('journeys', journey);
                if (journey.id === activeJourneyId) write('activeJourneyId', 'scratch');
                return { ok: true, journey, activeJourneyId: read('activeJourneyId') };
              }
              case 'resume-workspace': {
                const journey = await db.get('journeys', msg.journeyId);
                journey.archivedAt = null;
                await db.put('journeys', journey); write('activeJourneyId', journey.id);
                return { ok: true, journey, activeJourneyId: journey.id };
              }
              default: return {};
            }
          },
        },
      };
    });
    await page.goto(base);
    await page.evaluate(async () => {
      const db = await import('/extension/lib/db.js');
      for (const journey of [
        { id: 'scratch', kind: 'scratch', name: 'Scratch', createdAt: 1 },
        { id: 'project', name: 'Which documents do I need for this application?', createdAt: 3 },
        { id: 'empty-note', name: 'Optional note investigation', createdAt: 2 },
        { id: 'old', name: 'A previous investigation', createdAt: 0, archivedAt: 1760000000000, closingNote: 'I chose the apartment near the station. Revisit if the commute changes.', closingNoteAt: 1756684800000 },
      ]) await db.put('journeys', { ...journey, status: 'active', synthesis: null });
    });
    await page.goto(base + '/extension/journey/journey.html?j=project&archived=1');
    await page.locator('#archived-modal').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#archived-list .archived-item').count(), 1, 'Archived deep link opens browser');
    assert.equal(await page.locator('#journey-select option[value="old"]').count(), 0, 'Archive excluded from active picker');
    await page.locator('#archived-search').fill('commute changes');
    assert.equal(await page.locator('#archived-list .archived-item').count(), 1, 'Closing notes are searchable');
    await page.locator('#archived-search').fill('not a matching phrase');
    await page.waitForFunction(() => document.querySelector('#archived-list').textContent.includes('No archived research matches.'));
    await page.locator('#archived-close').click();
    await page.locator('#archive-btn').click();
    const closingNote = 'I concluded the checklist is sufficient.\nStill uncertain: appointment timing.\nRevisit if the application changes.';
    await page.locator('#closing-note').fill(closingNote);
    await page.locator('#archive-confirm').click();
    await page.locator('#archive-banner').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#archive-note').textContent(), closingNote);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('fixture:activeJourneyId'))), 'scratch');
    assert.equal(await page.locator('#journey-select optgroup').getAttribute('label'), 'Archived · viewing only');
    await page.screenshot({ path: '/tmp/research-trail-archive-1280.png' });
    for (const width of [1280, 900]) {
      await page.setViewportSize({ width, height: 800 });
      const clipped = await page.locator('#topbar').evaluate(element => [...element.children].filter(child => {
        const r = child.getBoundingClientRect();
        return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1);
      }).map(child => child.id || child.className));
      assert.deepEqual(clipped, [], `Topbar controls fit at ${width}px`);
      if (width === 900) await page.screenshot({ path: '/tmp/research-trail-archive-900.png' });
    }
    await page.locator('#archived-btn').click();
    await page.locator('#archived-search').fill('station');
    await page.waitForFunction(() => document.querySelectorAll('#archived-list .archived-item').length === 1);
    await page.screenshot({ path: '/tmp/research-trail-archived-browser-900.png' });
    await page.locator('#archived-list .archived-item').click();
    await page.waitForFunction(() => document.querySelector('#archive-note').textContent.includes('near the station'));
    assert.match(await page.locator('#archive-note-date').textContent(), /Closing note recorded .*2025/, 'Original closing note date is shown separately from archive date');
    assert.equal(await page.locator('#archive-note-date').isVisible(), true);
    const passiveMessages = await page.evaluate(() => window.__messages.filter(msg => ['switch-workspace', 'resume-workspace'].includes(msg.type)));
    assert.deepEqual(passiveMessages, [], 'Inspecting archives never switches or resumes capture');
    await page.locator('#resume-research-btn').click();
    await page.locator('#archive-banner').waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('fixture:activeJourneyId'))), 'old');
    const restored = await page.evaluate(async () => (await import('/extension/lib/db.js')).get('journeys', 'old'));
    assert.match(restored.closingNote, /near the station/, 'Resume preserves closing note');
    assert.equal(restored.archivedAt, null);
    await page.locator('#journey-select').selectOption('empty-note');
    await page.locator('#archive-btn').waitFor({ state: 'visible' });
    await page.locator('#archive-btn').click();
    await page.locator('#archive-confirm').click();
    await page.locator('#archive-banner').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#archive-note').textContent(), 'No closing note was added.', 'Closing note is optional');
    assert.equal(await page.locator('#archive-note-date').isVisible(), false, 'An empty note has no conclusion date');
    // A board with automatically placed cards used to save a new layout merely
    // by opening it. Archived investigation review must preserve its revision.
    await page.evaluate(async () => {
      const db = await import('/extension/lib/db.js');
      await db.put('evidenceBoards', {
        id: 'archived-board', journeyId: 'project', revision: 7, createdAt: 1, updatedAt: 2,
        content: { version: 1, title: 'A saved argument', subtitle: '', sample: false,
          nodes: [{ id: 'auto-card', type: 'claim', text: 'The saved conclusion is supported.', x: 80, y: 80, auto: true, ord: 0 }],
          links: [], steps: ['auto-card'] },
      });
    });
    const captureBeforeBoard = await page.evaluate(() => JSON.parse(localStorage.getItem('fixture:activeJourneyId')));
    await page.goto(base + '/extension/evidence/index.html?j=project&b=archived-board');
    await page.locator('#workspace-archive-notice').waitFor({ state: 'visible' });
    assert.match(await page.locator('#workspace-archive-notice').textContent(), /Archived research/);
    assert.equal(await page.locator('#workspace-archive-notice a').textContent(), 'Review / Resume research');
    assert.equal(await page.locator('#workspace-archive-notice a').getAttribute('href'), '../journey/journey.html?j=project');
    await page.locator('#canvas [data-node="auto-card"]').waitFor({ state: 'visible' });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 500)))));
    const reviewedBoard = await page.evaluate(async () => (await import('/extension/lib/db.js')).get('evidenceBoards', 'archived-board'));
    assert.equal(reviewedBoard.revision, 7, 'Reviewing an archived board does not persist automatic layout');
    assert.equal(reviewedBoard.content.nodes[0].x, 80, 'Reviewing preserves saved card positions');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('fixture:activeJourneyId'))), captureBeforeBoard, 'Reviewing an archived board leaves capture in its existing workspace');
    await page.screenshot({ path: '/tmp/research-trail-archived-board-900.png' });
    await page.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: 'resume-workspace', journeyId: 'project' });
      for (const listener of window.__runtimeListeners) listener({ type: 'trail-updated', journeyId: 'project' });
    });
    await page.locator('#workspace-archive-notice').waitFor({ state: 'hidden' });
    assert.deepEqual(errors, [], 'No browser script errors');
    console.log('PASS: archive optional note, archived deep link/search, passive viewing, explicit resume, metadata retention, archived-board review without layout saves and layout at 1280/900px.');
    console.log('Screenshots: /tmp/research-trail-archive-1280.png, /tmp/research-trail-archive-900.png, /tmp/research-trail-archived-browser-900.png, /tmp/research-trail-archived-board-900.png');
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
