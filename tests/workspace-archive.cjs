// Runs the production service worker against deterministic Chrome and storage
// adapters. No browser profile, installed extension, network, or AI is used.
// Run: node tests/workspace-archive.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const root = path.join(__dirname, '../extension');
const clone = value => value === undefined ? undefined : structuredClone(value);
const event = () => {
  const listeners = [];
  return { addListener: fn => listeners.push(fn), async fire(...args) { for (const fn of listeners) await fn(...args); } };
};
const stripModule = source => source.replace(/^import\s[\s\S]*?;\s*$/gm, '').replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|class)\b)/gm, '').replace(/^export\s*\{[^}]*\};?\s*$/gm, '');

function harness({ journeys, active = 'active', paused = false, session = {}, tabs } = {}) {
  const stores = Object.fromEntries(['journeys', 'nodes', 'edges', 'jobs', 'topics', 'evidenceBoards', 'evidenceCaptures'].map(name => [name, new Map()]));
  const seed = (name, records) => records.forEach(record => stores[name].set(record.id, clone(record)));
  seed('journeys', journeys || [
    { id: 'scratch', name: 'Scratch', kind: 'scratch', status: 'active', createdAt: 1 },
    { id: 'active', name: 'Application documents', status: 'active', createdAt: 20 },
    { id: 'other', name: 'Next question', status: 'active', createdAt: 30 },
    { id: 'archived', name: 'Earlier question', status: 'active', createdAt: 40, archivedAt: 100, closingNote: 'Enough to act.', closingNoteAt: 100 },
  ]);
  const node = (id, journeyId, url) => ({ id, journeyId, url, host: new URL(url).hostname, title: id, text: 'Original source text', excerpt: 'Original', visits: [{ at: 10 }], timeSpent: 5, notes: 'Keep my notes', highlights: [{ text: 'Keep this quotation', at: 12 }], summary: ['Original summary'], tags: ['original'], createdAt: 10 });
  seed('nodes', [node('n-active', 'active', 'https://example.org/current'), node('n-archived', 'archived', 'https://example.org/earlier')]);
  seed('edges', [{ id: 'e1', journeyId: 'active', from: 'n-active', to: 'n-active', type: 'manual', label: 'Keep this connection' }]);
  seed('evidenceBoards', [{ id: 'board1', journeyId: 'active', revision: 2, content: { title: 'What is needed?', nodes: [{ id: 'claim1', type: 'claim', text: 'My answer' }], links: [], steps: ['claim1'] } }]);
  seed('evidenceCaptures', [{ id: 'quote1', journeyId: 'active', quote: 'Exact wording', capturedAt: 12 }]);
  const db = {
    async get(name, id) { return clone(stores[name].get(id)); },
    async getAll(name) { return [...stores[name].values()].map(clone); },
    async put(name, record) { stores[name].set(record.id, clone(record)); return clone(record); },
    async update(name, id, fn) { const previous = await this.get(name, id); if (!previous) return undefined; return this.put(name, fn(previous)); },
    async remove(name, id) { stores[name].delete(id); },
    async removeKeys(name, ids) { ids.forEach(id => stores[name].delete(id)); },
    async getByIndex(name, index, value) {
      const key = ({ byJourney: 'journeyId', byStatus: 'status' })[index];
      assert.ok(key, 'Unexpected test index: ' + index);
      return (await this.getAll(name)).filter(record => record[key] === value);
    },
    async getOneByIndex(name, index, value) {
      const keys = ({ byJourneyUrl: ['journeyId', 'url'], byJourneyPair: ['journeyId', 'from', 'to', 'type'] })[index];
      assert.ok(keys, 'Unexpected test index: ' + index);
      return (await this.getAll(name)).find(record => keys.every((key, i) => record[key] === value[i]));
    },
  };
  const local = { activeJourneyId: active, paused, canonVersion: 100, settings: { tabGroupSync: false, aiPaused: true, autoReturnMinutes: 0, scratchLite: true } };
  const sessionState = { tabState: {}, wsGroups: {}, ...clone(session) };
  const storage = data => ({
    async get(keys) { if (keys == null) return clone(data); if (typeof keys === 'string') keys = [keys]; return Object.fromEntries(keys.filter(key => key in data).map(key => [key, clone(data[key])])); },
    async set(patch) { Object.assign(data, clone(patch)); },
    async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; },
  });
  const tabRecords = new Map((tabs || [{ id: 1, url: 'https://example.org/current', active: true, windowId: 1, groupId: -1, incognito: false }]).map(tab => [tab.id, clone(tab)]));
  const calls = { scripts: [], captures: [], removedTabs: [], groups: [], notifications: [], errors: [] };
  const chrome = {
    storage: { local: storage(local), session: storage(sessionState) },
    runtime: { onInstalled: event(), onStartup: event(), onMessage: event(), getURL: value => 'chrome-extension://test/' + value, async sendMessage(msg) { calls.notifications.push(clone(msg)); return null; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    contextMenus: { onClicked: event(), removeAll(fn) { fn?.(); }, create() {} },
    commands: { onCommand: event() },
    alarms: { onAlarm: event(), create() {} },
    idle: { queryState(_seconds, fn) { fn('idle'); } },
    sidePanel: { async open() {} },
    tabGroups: { TAB_GROUP_ID_NONE: -1, onRemoved: event(), async get(id) { return { id, color: 'grey' }; }, async update(id, patch) { calls.groups.push({ id, ...clone(patch) }); } },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: event(), async update() {}, async getLastFocused() { return { id: 1 }; } },
    tabs: {
      onRemoved: event(), onUpdated: event(), onActivated: event(),
      async query(query) { return [...tabRecords.values()].filter(tab => (!query.active || tab.active) && (query.windowId == null || query.windowId === tab.windowId)).map(clone); },
      async get(id) { const tab = tabRecords.get(id); if (!tab) throw new Error('No such tab'); return clone(tab); },
      async create(patch) { const id = Math.max(0, ...tabRecords.keys()) + 1; const tab = { id, windowId: 1, groupId: -1, incognito: false, ...clone(patch) }; tabRecords.set(id, tab); return clone(tab); },
      async update(id, patch) { Object.assign(tabRecords.get(id), clone(patch)); return clone(tabRecords.get(id)); },
      async remove(id) { calls.removedTabs.push(id); tabRecords.delete(id); },
      async group() { return 99; },
      async ungroup(ids) { for (const id of Array.isArray(ids) ? ids : [ids]) tabRecords.get(id).groupId = -1; },
      async captureVisibleTab() { throw new Error('Screenshots are not expected in this test'); },
    },
    scripting: { async executeScript(options) { calls.scripts.push(options); return []; } },
    webNavigation: { onCreatedNavigationTarget: event(), onCommitted: event(), onHistoryStateUpdated: event(), onCompleted: event() },
  };
  const timers = new Map(); let timerId = 0;
  const context = vm.createContext({
    chrome, db, URL, URLSearchParams, Date, structuredClone, crypto: webcrypto,
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); },
    console: { ...console, error: (...args) => calls.errors.push(args) },
    async captureEvidence(tab, info, journeyId) { calls.captures.push({ tab: clone(tab), info: clone(info), journeyId }); return { id: 'capture-test', journeyId, quote: '', capturedAt: Date.now() }; },
    async openBoard() {}, async resumeBoard() {}, async reopenAfterReload() {}, async forgetTab() {},
    showCaptureToast() {}, evidenceCard() {}, noteCard() {}, async saveBoard() {}, ollama: {}, opener: {}, collectSelection() {}, pickRegion() {},
  });
  for (const file of ['lib/util.js', 'lib/workspaces.js', 'lib/handoff.js', 'background.js']) vm.runInContext(stripModule(fs.readFileSync(path.join(root, file), 'utf8')), context, { filename: file });
  const worker = vm.runInContext('({ handleMessage, handleNavigation, captureTarget, ensureActiveWorkspace, workspaceOfTab, onPageCaptured, rebuildTabState })', context);
  const message = async (type, extra = {}, sender = {}) => {
    try { return clone(await worker.handleMessage({ type, ...extra }, sender)); }
    catch (error) { return { error: error.message }; }
  };
  const loadEvidence = () => {
    for (const file of ['evidence/workspace.js', 'evidence/capture-background.js']) vm.runInContext(stripModule(fs.readFileSync(path.join(root, file), 'utf8')), context, { filename: file });
    return vm.runInContext('({ openWorkspace, createBoard, saveJot, savePickedPassage, captureEvidence })', context);
  };
  return { db, stores, seed, worker, message, chrome, local, session: sessionState, tabs: tabRecords, calls, loadEvidence };
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('archiving retains the complete investigation and preserves pause', async () => {
  const h = harness({ paused: true, session: { tabState: { 1: { nodeId: 'n-active', url: 'https://example.org/current' } }, openers: { 2: 'n-active' } } });
  const retained = Object.fromEntries(await Promise.all(['nodes', 'edges', 'evidenceBoards', 'evidenceCaptures'].map(async name => [name, await h.db.getAll(name)])));
  const result = await h.message('archive-workspace', { journeyId: 'active', closingNote: 'I have enough to act. Revisit if the requirements change.' });
  assert.equal(result.ok, true, result.error);
  assert.ok(result.journey.archivedAt > 0);
  assert.equal(result.journey.closingNote, 'I have enough to act. Revisit if the requirements change.');
  assert.ok(result.journey.closingNoteAt > 0);
  assert.equal(h.local.activeJourneyId, 'scratch');
  assert.equal(h.local.paused, true, 'Archiving must not resume globally paused capture');
  for (const [name, records] of Object.entries(retained)) assert.deepEqual(await h.db.getAll(name), records, name + ' must survive archive');
  assert.deepEqual(h.calls.removedTabs, [], 'Archive does not close browser tabs');
});

test('archiving another workspace leaves current research active; Scratch stays available', async () => {
  const h = harness();
  assert.equal((await h.message('archive-workspace', { journeyId: 'other', closingNote: '' })).ok, true);
  assert.equal(h.local.activeJourneyId, 'active');
  assert.ok((await h.db.get('journeys', 'other')).archivedAt);
  assert.ok((await h.message('archive-workspace', { journeyId: 'scratch' })).error);
  assert.ok(!(await h.db.get('journeys', 'scratch')).archivedAt);
  assert.ok((await h.message('archive-workspace', { journeyId: 'missing' })).error);
});

test('startup and ordinary switching cannot reactivate an archive', async () => {
  const h = harness({ active: 'archived' });
  const activeId = await h.worker.ensureActiveWorkspace();
  assert.notEqual(activeId, 'archived');
  assert.ok(!(await h.db.get('journeys', activeId)).archivedAt);
  const before = h.local.activeJourneyId;
  assert.ok((await h.message('switch-workspace', { journeyId: 'archived' })).error);
  assert.equal(h.local.activeJourneyId, before);
  const allArchived = harness({ active: null, journeys: [{ id: 'archived', name: 'Only old research', createdAt: 30, archivedAt: 100 }] });
  const fallback = await allArchived.worker.ensureActiveWorkspace();
  assert.ok(!(await allArchived.db.get('journeys', fallback)).archivedAt);
});

test('old grouped tabs cannot resume or add pages to archived research', async () => {
  const tab = { id: 2, url: 'https://example.org/earlier', windowId: 1, groupId: 8, active: true, incognito: false };
  const h = harness({ tabs: [tab], session: { wsGroups: { '1:archived': 8 }, tabState: { 2: { nodeId: 'n-archived', url: tab.url } } } });
  const before = await h.db.get('nodes', 'n-archived');
  await h.chrome.tabs.onActivated.fire({ tabId: 2 });
  assert.equal(h.local.activeJourneyId, 'active');
  h.tabs.get(2).url = 'https://example.org/new-link';
  await h.worker.handleNavigation({ tabId: 2, url: h.tabs.get(2).url, transitionType: 'link' });
  assert.equal(h.local.activeJourneyId, 'active');
  assert.deepEqual(await h.db.getByIndex('nodes', 'byJourney', 'archived'), [before]);
});

test('late page captures from archived tabs cannot overwrite a current same-URL source', async () => {
  const h = harness({ session: { tabState: { 2: { nodeId: 'n-archived', url: 'https://example.org/earlier' } } } });
  const current = await h.db.get('nodes', 'n-active');
  current.url = 'https://example.org/earlier'; await h.db.put('nodes', current);
  const originalArchive = await h.db.get('nodes', 'n-archived');
  await h.message('page-captured', { payload: { url: current.url, title: 'Late capture', text: 'Different page text' } }, { tab: { id: 2, url: current.url } });
  assert.deepEqual(await h.db.get('nodes', current.id), current);
  assert.deepEqual(await h.db.get('nodes', 'n-archived'), originalArchive);
});

test('normal current-page captures still work when an archive contains the same URL', async () => {
  const h = harness({ session: { tabState: { 1: { nodeId: 'n-active', url: 'https://example.org/current' } } } });
  const historical = await h.db.get('nodes', 'n-archived');
  historical.url = 'https://example.org/current'; await h.db.put('nodes', historical);
  const result = await h.message('page-captured', { payload: { url: historical.url, title: 'Fresh current title', text: 'Fresh current source text', excerpt: 'Fresh excerpt' } }, { tab: await h.chrome.tabs.get(1) });
  assert.ok(!result.error, result.error);
  const current = await h.db.get('nodes', 'n-active');
  assert.equal(current.title, 'Fresh current title');
  assert.equal(current.text, 'Fresh current source text');
  assert.equal(current.excerpt, 'Fresh excerpt');
  assert.deepEqual(await h.db.get('nodes', historical.id), historical);
});

test('tab-map cannot reattach a passive archived source by its current-workspace URL', async () => {
  const h = harness({ session: { archiveViews: { 1: 'archived' } } });
  const current = await h.db.get('nodes', 'n-active');
  const result = await h.message('tab-map');
  assert.ok(!result.error, result.error);
  assert.equal(result.activeNodeId, null);
  assert.deepEqual(result.byNode, {});
  assert.deepEqual(h.session.tabState, {}, 'URL repair must not reattach a passive source tab');
  await h.message('page-captured', { payload: { url: current.url, title: 'Passive source title' } }, { tab: await h.chrome.tabs.get(1) });
  assert.deepEqual(await h.db.get('nodes', current.id), current);
});

test('creating a new investigation from an archived source releases its passive tab', async () => {
  const tab = { id: 1, url: 'https://example.org/earlier', active: true, windowId: 1, groupId: 8, incognito: false };
  const h = harness({ tabs: [tab], session: { wsGroups: { '1:archived': 8 }, archiveViews: { 1: 'archived' } } });
  const archived = await h.db.get('nodes', 'n-archived');
  const result = await h.message('create-workspace', { name: 'A new question from this source' });
  assert.ok(result.journey?.id, result.error);
  const journeyId = result.journey.id;
  assert.equal(h.local.activeJourneyId, journeyId);
  assert.ok(!h.session.archiveViews[1], 'Deliberate adoption clears the passive marker');
  assert.equal(h.tabs.get(1).groupId, -1, 'The source leaves its old archived tab group');
  const fresh = await h.db.getOneByIndex('nodes', 'byJourneyUrl', [journeyId, tab.url]);
  assert.ok(fresh, 'The source starts the new investigation');
  assert.equal(h.session.tabState[1].nodeId, fresh.id);
  await h.message('page-captured', { payload: { url: tab.url, title: 'Source in the new investigation' } }, { tab: await h.chrome.tabs.get(1) });
  assert.equal((await h.db.get('nodes', fresh.id)).title, 'Source in the new investigation');
  assert.deepEqual(await h.db.get('nodes', archived.id), archived);
  assert.ok((await h.db.get('journeys', 'archived')).archivedAt, 'The earlier investigation remains archived');
});

test('archiving another investigation retains foreground focus accounting', async () => {
  const h = harness({ session: { focus: { tabId: 1, nodeId: 'n-active', since: Date.now() - 10000 }, tabState: { 1: { nodeId: 'n-active', url: 'https://example.org/current' } } } });
  assert.equal((await h.message('archive-workspace', { journeyId: 'other' })).ok, true);
  assert.equal(h.session.focus?.nodeId, 'n-active');
  assert.equal(h.session.focus?.tabId, 1);
  assert.equal(h.local.activeJourneyId, 'active');
});

test('capture routing skips archived last boards and rejects an explicit archived target', async () => {
  const h = harness();
  h.local.lastBoard = { journeyId: 'archived', boardId: 'old-board' };
  assert.equal((await h.worker.captureTarget()).journeyId, 'active');
  const result = await h.message('capture-evidence-from-panel', { journeyId: 'archived' });
  assert.ok(result.error, 'A stale panel must not save into archived research');
  assert.deepEqual(h.calls.captures, []);
});

test('opening an archived source keeps the archive and current capture workspace unchanged', async () => {
  const h = harness();
  const before = await h.db.get('nodes', 'n-archived');
  const result = await h.message('focus-node', { nodeId: 'n-archived' });
  assert.ok(!result.error, result.error);
  assert.ok([...h.tabs.values()].some(tab => tab.url === before.url), 'The historical source remains openable');
  assert.equal(h.local.activeJourneyId, 'active');
  assert.deepEqual(await h.db.get('nodes', 'n-archived'), before);
});

test('explicit resume restores capture while retaining the dated closing note', async () => {
  const h = harness();
  const before = await h.db.get('journeys', 'archived');
  const result = await h.message('resume-workspace', { journeyId: 'archived' });
  assert.equal(result.ok, true, result.error);
  assert.ok(!result.journey.archivedAt);
  assert.equal(result.journey.closingNote, before.closingNote);
  assert.equal(result.journey.closingNoteAt, before.closingNoteAt);
  assert.equal(h.local.activeJourneyId, 'archived');
  assert.equal(h.local.paused, false);
  assert.ok((await h.message('resume-workspace', { journeyId: 'missing' })).error);
});

test('resuming clears passive tab markers and collects new navigation again', async () => {
  const h = harness({ session: { tabState: { 1: { nodeId: 'n-active', url: 'https://example.org/current' } } } });
  assert.equal((await h.message('archive-workspace', { journeyId: 'active', closingNote: 'My dated answer' })).ok, true);
  assert.equal(h.session.archiveViews[1], 'active');
  const historical = await h.db.get('nodes', 'n-active');
  await h.worker.handleNavigation({ tabId: 1, url: 'https://example.org/paused-link', transitionType: 'link' });
  assert.equal((await h.db.getByIndex('nodes', 'byJourney', 'active')).length, 1);
  assert.equal((await h.message('resume-workspace', { journeyId: 'active' })).ok, true);
  assert.ok(!Object.values(h.session.archiveViews).includes('active'));
  h.tabs.get(1).url = 'https://example.org/resumed-link';
  assert.equal(await h.worker.handleNavigation({ tabId: 1, url: h.tabs.get(1).url, transitionType: 'link' }), true);
  const fresh = await h.db.getOneByIndex('nodes', 'byJourneyUrl', ['active', h.tabs.get(1).url]);
  assert.ok(fresh);
  assert.equal(fresh.visits.length, 1);
  await h.message('page-captured', { payload: { url: fresh.url, title: 'Resumed source title' } }, { tab: await h.chrome.tabs.get(1) });
  assert.equal((await h.db.get('nodes', fresh.id)).title, 'Resumed source title');
  assert.deepEqual(await h.db.get('nodes', historical.id), historical);
});

test('board and evidence entry points reject new collection into an archive', async () => {
  const h = harness();
  const evidence = h.loadEvidence();
  const page = await h.db.get('nodes', 'n-archived');
  const previous = await h.db.getAll('evidenceCaptures');
  await assert.rejects(evidence.createBoard('archived'), /[Rr]esume research/);
  await assert.rejects(evidence.saveJot('archived', 'A new thought'), /[Rr]esume research/);
  await assert.rejects(evidence.savePickedPassage('archived', page, 'A passage'), /[Rr]esume research/);
  await assert.rejects(evidence.captureEvidence(await h.chrome.tabs.get(1), { selectionText: 'A passage' }, 'archived'), /[Rr]esume research/);
  await assert.rejects(evidence.openWorkspace(new URLSearchParams({ j: 'archived' })), /archived workspace has no evidence boards/);
  assert.equal((await h.db.getByIndex('evidenceBoards', 'byJourney', 'archived')).length, 0, 'Viewing must not create an empty board');
  assert.deepEqual(await h.db.getAll('evidenceCaptures'), previous);
});

test('a selection finishing after archival cannot save late evidence', async () => {
  const h = harness();
  const evidence = h.loadEvidence();
  const previous = await h.db.getAll('evidenceCaptures');
  h.chrome.scripting.executeScript = async () => {
    await h.db.update('journeys', 'active', journey => ({ ...journey, archivedAt: Date.now() }));
    return [{ result: { quote: 'Selected passage', view: 'original', url: 'https://example.org/current' } }];
  };
  await assert.rejects(evidence.captureEvidence(await h.chrome.tabs.get(1), { selectionText: 'Selected passage' }, 'active'), /[Rr]esume research/);
  assert.deepEqual(await h.db.getAll('evidenceCaptures'), previous);
});

(async () => {
  for (const { name, fn } of cases) {
    await fn();
    console.log('PASS: ' + name);
  }
  console.log(`${cases.length} workspace archive checks passed.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
