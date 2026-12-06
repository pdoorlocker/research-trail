// Run with Node and Playwright available (NODE_PATH may point to its package directory).
const { readFileSync } = require('node:fs');
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const source = readFileSync(require('node:path').join(__dirname, '../extension/amtshelfer/content.js'), 'utf8');
  const browser = await chromium.launch({ headless: true, channel: process.env.BROWSER_CHANNEL || undefined });
  try {
    const page = await browser.newPage();
    const results = await page.evaluate(async source => {
      const section = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
      // Exercise production functions with a deterministic translator and storage.
      const make = new Function(`
        ${section('  const SKIP_KEEP_SELECTOR', '  // Formatting-only tags')}
        const originalHtml = new Map(), pageStore = {}, pageKey = 'test-page';
        const settings = { translateBackend: 'chrome' };
        const norm = s => s.replace(/\\s+/g, ' ').trim();
        const blockText = el => norm(el.textContent);
        const translateText = async text => 'EN: ' + text;
        const underlineGlossaryTerms = () => {};
        const fnv1a = text => text;
        const persist = fn => { fn({}); return Promise.resolve(); };
        const translationsHidden = false;
        let applied = 0;
        const applyEnglish = () => { applied++; };
        ${section('  function saveEntry(', '  function saveGlossary(')}
        ${section('  function adopt(', '  function scanBlocks(')}
        ${section('  const LETTER =', '  // ---------- actions ----------')}
        return { translateElement, adopt, saveEntry, pageStore, getApplied: () => applied };
      `);
      const api = make();
      const check = (ok, message) => { if (!ok) throw new Error(message); };
      const fixture = html => {
        const el = document.createElement('li');
        el.innerHTML = html;
        document.body.append(el);
        return el;
      };
      const card = fixture(`<a href="/bewilligung" class="AnchorCard">
        <span class="AnchorCard__title">Verordnung zur Bewilligung einreichen</span>
        <span class="AnchorCard__subtitle">Verordnung zur Bewilligung einreichen</span>
        <span class="AnchorCard__link-text">Zum Service</span>
        <span class="AnchorCard__icon"><div class="sv-like-img"><img src="icon.svg" alt="Verordnung Icon"></div></span>
      </a>`);
      const originalNodes = [...card.querySelectorAll('*')];
      const patch = await api.translateElement(card);
      check(originalNodes.every(n => card.contains(n)), 'Card elements must survive in place');
      for (const name of ['title', 'subtitle', 'link-text']) {
        check(card.querySelector('.AnchorCard__' + name).textContent.startsWith('EN: '), name + ' must translate separately');
      }
      check(card.querySelector('a').getAttribute('href') === '/bewilligung', 'Link destination survives');
      check(card.querySelector('img').alt === 'Verordnung Icon', 'Icon remains untouched');
      check(patch.enHtml.includes('AnchorCard__title'), 'Saved English preserves wrappers');

      const nested = fixture('<span><em><span style="font-weight:bold">Titel</span></em></span> <span id="subtitle">Untertitel</span>');
      const nestedNodes = [...nested.querySelectorAll('*')];
      await api.translateElement(nested);
      check(nestedNodes.every(n => nested.contains(n)), 'Unstyled ancestors must preserve styled descendants');
      check(nested.querySelector('[style]').textContent === 'EN: Titel', 'Nested text translates');

      const icon = fixture('Zum Service<span></span>');
      await api.translateElement(icon);
      check(icon.querySelector('span'), 'Empty presentational wrapper survives the plain-block fast path');
      const plain = fixture('Ein einfacher Absatz');
      await api.translateElement(plain);
      check(plain.textContent === 'EN: Ein einfacher Absatz', 'Plain-text translation still works');

      const cached = fixture('<span class="title">Alter Titel</span>');
      api.pageStore['Alter Titel'] = { en: 'Broken title', enHtml: 'Broken title', read: true, explain: 'Keep explanation' };
      api.adopt(cached);
      const entry = api.pageStore['Alter Titel'];
      check(!entry.en && !entry.enHtml && entry.read && entry.explain === 'Keep explanation', 'Only stale English is discarded');
      check(api.getApplied() === 0, 'Broken cached translation is never applied');
      await api.saveEntry('Alter Titel', { en: 'Fixed title', enHtml: '<span class="title">Fixed title</span>' });
      api.adopt(fixture('<span class="title">Alter Titel</span>'));
      check(api.getApplied() === 1, 'New cache entries are reused');
      api.pageStore['Ein Absatz'] = { en: 'A paragraph' };
      api.adopt(fixture('Ein Absatz'));
      check(api.getApplied() === 2, 'Existing plain-text cache remains reusable');
      return ['card wrappers and icon', 'nested styled wrappers', 'empty presentational elements', 'plain text', 'stale and current caches'];
    }, source);
    assert.equal(results.length, 5);
    console.log('PASS: ' + results.join(', ') + '.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
