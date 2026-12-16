// Unit and worker-level tests for the NoteBoard -> Research Trail handoff URL
// (http://trail.localhost/open?g=<name>&u=<url>...).
// Run: node tests/handoff-open.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  HANDOFF_HOST,
  HANDOFF_PATH,
  MAX_HANDOFF_LINKS,
  MAX_WORKSPACE_NAME_LENGTH,
  isHandoffUrl,
  isOutsideOpenedHandoffTab,
  isTrailLocalhostUrl,
  normalizeWorkspaceName,
  parseHandoffUrl,
  validateHandoffTargetUrl,
} from '../extension/lib/handoff.js';
import { isCapturable } from '../extension/lib/util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.join(__dirname, '../extension');
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const stripModule = (source) =>
  source
    .replace(/^import\s[\s\S]*?;\s*$/gm, '')
    .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|class)\b)/gm, '')
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');

const event = () => {
  const listeners = [];
  return {
    listeners,
    addListener(fn, filter) {
      listeners.push({ fn, filter });
    },
    async fire(...args) {
      for (const { fn } of listeners) await fn(...args);
    },
  };
};

function createHarness({
  journeys,
  nodes = [],
  active = 'scratch',
  paused = false,
  session = {},
  tabs,
  groups = {},
  windows,
  hasTabGroups = true,
  lastCaptureAt = 0,
} = {}) {
  const stores = Object.fromEntries(
    ['journeys', 'nodes', 'edges', 'jobs', 'topics', 'evidenceBoards', 'evidenceCaptures'].map((name) => [name, new Map()]),
  );
  const seed = (name, records) => records.forEach((r) => stores[name].set(r.id, clone(r)));
  seed(
    'journeys',
    journeys || [
      { id: 'scratch', name: 'Scratch', kind: 'scratch', status: 'active', createdAt: 1 },
      { id: 'existing', name: 'Existing Task', status: 'active', createdAt: 20 },
      { id: 'archived', name: 'Archived Task', status: 'active', createdAt: 30, archivedAt: 100, closingNote: 'Done earlier.', closingNoteAt: 100 },
    ],
  );
  seed('nodes', nodes);

  const db = {
    async get(name, id) { return clone(stores[name].get(id)); },
    async getAll(name) { return [...stores[name].values()].map(clone); },
    async put(name, record) { stores[name].set(record.id, clone(record)); return clone(record); },
    async update(name, id, fn) {
      const prev = await this.get(name, id);
      if (!prev) return undefined;
      return this.put(name, fn(prev));
    },
    async remove(name, id) { stores[name].delete(id); },
    async removeKeys(name, ids) { ids.forEach((id) => stores[name].delete(id)); },
    async getByIndex(name, index, value) {
      const key = ({ byJourney: 'journeyId', byStatus: 'status' })[index];
      assert.ok(key, `Unexpected index: ${index}`);
      return (await this.getAll(name)).filter((r) => r[key] === value);
    },
    async getOneByIndex(name, index, value) {
      const keys = ({ byJourneyUrl: ['journeyId', 'url'], byJourneyPair: ['journeyId', 'from', 'to', 'type'] })[index];
      assert.ok(keys, `Unexpected index: ${index}`);
      return (await this.getAll(name)).find((r) => keys.every((k, i) => r[k] === value[i]));
    },
  };

  const local = {
    activeJourneyId: active,
    paused,
    canonVersion: 100,
    lastCaptureAt,
    settings: { tabGroupSync: true, aiPaused: true, autoReturnMinutes: 30, scratchLite: true },
  };
  const sessionState = { tabState: {}, wsGroups: {}, ...clone(session) };
  const storage = (data) => ({
    async get(keys) {
      if (keys == null) return clone(data);
      if (typeof keys === 'string') keys = [keys];
      return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, clone(data[k])]));
    },
    async set(patch) { Object.assign(data, clone(patch)); },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k]; },
  });

  const tabRecords = new Map(
    (tabs || [{ id: 10, url: 'about:blank', active: true, windowId: 1, groupId: -1, incognito: false }])
      .map((t) => [t.id, clone(t)]),
  );
  const groupRecords = new Map(Object.entries(groups).map(([id, g]) => [Number(id), clone({ id: Number(id), ...g })]));
  const windowRecords = new Map(
    (windows || [{ id: 1, incognito: false, focused: true, type: 'normal' }]).map((w) => [w.id, clone(w)]),
  );
  let nextGroupId = Math.max(100, ...groupRecords.keys(), 0) + 1;
  const calls = {
    createdTabs: [],
    updatedTabs: [],
    removedTabs: [],
    groupedCalls: [],
    groupUpdates: [],
    deletedHistory: [],
    focusedWindows: [],
    createdWindows: [],
    fetches: [],
    tabRemoveOrderVsCreate: [],
  };

  const chrome = {
    storage: { local: storage(local), session: storage(sessionState) },
    runtime: {
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      getURL: (v) => `moz-extension://test/${v}`,
      async sendMessage() { return null; },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    contextMenus: { onClicked: event(), removeAll(fn) { fn?.(); }, create() {} },
    commands: { onCommand: event() },
    alarms: { onAlarm: event(), create() {} },
    idle: { queryState(_s, fn) { fn('idle'); } },
    sidePanel: { async open() {} },
    history: {
      onVisited: event(),
      async deleteUrl({ url }) { calls.deletedHistory.push(url); },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: event(),
      async getAll() { return [...windowRecords.values()].map(clone); },
      async create(opts) {
        const id = Math.max(0, ...windowRecords.keys()) + 1;
        const win = { id, incognito: !!opts.incognito, focused: !!opts.focused, type: 'normal' };
        windowRecords.set(id, win);
        const tabId = Math.max(0, ...tabRecords.keys()) + 1;
        const tab = { id: tabId, windowId: id, url: opts.url, active: true, groupId: -1, incognito: !!opts.incognito };
        tabRecords.set(tabId, tab);
        calls.createdWindows.push({ id, ...clone(opts) });
        calls.createdTabs.push(clone(tab));
        calls.tabRemoveOrderVsCreate.push(`create:${tabId}`);
        return { ...clone(win), tabs: [clone(tab)] };
      },
      async update(id, patch) {
        const w = windowRecords.get(id);
        if (w) Object.assign(w, clone(patch));
        calls.focusedWindows.push({ id, ...clone(patch) });
      },
      async getLastFocused() { return { id: 1 }; },
    },
    tabs: {
      onRemoved: event(),
      onUpdated: event(),
      onActivated: event(),
      async query(q = {}) {
        return [...tabRecords.values()]
          .filter((t) => (!q.active || t.active) && (q.windowId == null || q.windowId === t.windowId))
          .map(clone);
      },
      async get(id) {
        const t = tabRecords.get(id);
        if (!t) throw new Error(`No such tab ${id}`);
        return clone(t);
      },
      async create(patch) {
        const id = Math.max(0, ...tabRecords.keys()) + 1;
        const tab = { id, windowId: 1, groupId: -1, incognito: false, active: false, ...clone(patch) };
        if (tab.active) {
          for (const existing of tabRecords.values()) {
            if (existing.windowId === tab.windowId) existing.active = false;
          }
        }
        tabRecords.set(id, tab);
        calls.createdTabs.push(clone(tab));
        calls.tabRemoveOrderVsCreate.push(`create:${id}`);
        return clone(tab);
      },
      async update(id, patch) {
        const tab = tabRecords.get(id);
        if (!tab) throw new Error(`No such tab ${id}`);
        if (patch.active) {
          for (const existing of tabRecords.values()) {
            if (existing.windowId === tab.windowId) existing.active = false;
          }
        }
        Object.assign(tab, clone(patch));
        calls.updatedTabs.push({ id, ...clone(patch) });
        return clone(tab);
      },
      async remove(id) {
        calls.removedTabs.push(id);
        calls.tabRemoveOrderVsCreate.push(`remove:${id}`);
        tabRecords.delete(id);
        await chrome.tabs.onRemoved.fire(id);
      },
      async ungroup(ids) {
        for (const id of Array.isArray(ids) ? ids : [ids]) {
          if (tabRecords.get(id)) tabRecords.get(id).groupId = -1;
        }
      },
      ...(hasTabGroups
        ? {
            async group({ tabIds, groupId, createProperties }) {
              const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
              let gid = groupId;
              if (gid == null) {
                gid = nextGroupId++;
                groupRecords.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1, title: '', color: 'blue', collapsed: false });
              }
              for (const id of ids) {
                const t = tabRecords.get(id);
                if (t) t.groupId = gid;
              }
              calls.groupedCalls.push({ tabIds: ids, groupId: gid, created: groupId == null });
              return gid;
            },
          }
        : {}),
    },
    ...(hasTabGroups
      ? {
          tabGroups: {
            TAB_GROUP_ID_NONE: -1,
            onRemoved: event(),
            async get(id) {
              const g = groupRecords.get(id);
              if (!g) throw new Error(`No such group ${id}`);
              return clone(g);
            },
            async update(id, patch) {
              const g = groupRecords.get(id);
              if (!g) throw new Error(`No such group ${id}`);
              Object.assign(g, clone(patch));
              calls.groupUpdates.push({ id, ...clone(patch) });
              return clone(g);
            },
          },
        }
      : {}),
    scripting: { async executeScript() { return []; } },
    webNavigation: {
      onBeforeNavigate: event(),
      onCreatedNavigationTarget: event(),
      onCommitted: event(),
      onHistoryStateUpdated: event(),
      onCompleted: event(),
    },
  };

  const context = vm.createContext({
    chrome,
    db,
    URL,
    URLSearchParams,
    Date,
    structuredClone,
    crypto: webcrypto,
    fetch: async (...args) => {
      calls.fetches.push(args);
      throw new Error('Handoff handler must never call fetch()');
    },
    setTimeout,
    clearTimeout,
    console,
    captureEvidence: async () => ({}),
    openBoard: async () => {},
    resumeBoard: async () => {},
    reopenAfterReload: async () => {},
    forgetTab: async () => {},
    showCaptureToast() {},
    evidenceCard() {},
    noteCard() {},
    saveBoard: async () => {},
    ollama: {},
    opener: {},
    collectSelection() {},
    pickRegion() {},
  });

  for (const file of ['lib/util.js', 'lib/workspaces.js', 'lib/handoff.js', 'background.js']) {
    vm.runInContext(stripModule(fs.readFileSync(path.join(extRoot, file), 'utf8')), context, { filename: file });
  }
  const worker = vm.runInContext('({ handleHandoffNavigation, handleNavigation })', context);
  return { db, stores, chrome, local, session: sessionState, tabs: tabRecords, groups: groupRecords, calls, worker };
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

// ---------- Pure URL parsing & validation ----------

test('parses valid handoff URL with single and multiple encoded links', () => {
  const one = parseHandoffUrl('http://trail.localhost/open?g=Book+Visa&u=https%3A%2F%2Fexample.com%2Fform');
  assert.deepEqual(one, { name: 'Book Visa', urls: ['https://example.com/form'] });

  const multi = parseHandoffUrl(
    'http://trail.localhost/open?g=Wohnung%20suchen%20%E2%80%94%20Wien&u=https%3A%2F%2Fa.example%2Fsearch%3Fq%3D1020%26p%3D2%23top&u=http%3A%2F%2Flocalhost%3A3000%2Fnotes&extra=ignored',
  );
  assert.deepEqual(multi, {
    name: 'Wohnung suchen — Wien',
    urls: ['https://a.example/search?q=1020&p=2#top', 'http://localhost:3000/notes'],
  });
  assert.equal(isHandoffUrl('http://trail.localhost/open?g=Test&u=https://example.com'), true);
});

test('deduplicates identical links and normalizes workspace name', () => {
  const parsed = parseHandoffUrl(
    'http://trail.localhost/open?g=%20%20Tax%0A%09Return%20%202026%20&u=https%3A%2F%2Fexample.com&u=https%3A%2F%2Fexample.com%2F&u=https%3A%2F%2Fexample.org%2Fa',
  );
  assert.deepEqual(parsed, {
    name: 'Tax Return 2026',
    urls: ['https://example.com/', 'https://example.org/a'],
  });

  const longName = normalizeWorkspaceName('a'.repeat(MAX_WORKSPACE_NAME_LENGTH + 40));
  assert.equal(longName.length, MAX_WORKSPACE_NAME_LENGTH);
});

test('filters out unsafe/malformed link schemes while keeping valid links', () => {
  const mixed = parseHandoffUrl(
    'http://trail.localhost/open?g=Mixed&u=javascript%3Aalert(1)&u=https%3A%2F%2Fvalid.example%2Fpage&u=file%3A%2F%2F%2Fetc%2Fpasswd&u=http%3A%2F%2Ftrail.localhost%2Fopen%3Fg%3Dloop%26u%3Dhttps%3A%2F%2Fa.com&u=https%3A%2F%2Fuser%3Apass%40spoof.example%2F',
  );
  assert.deepEqual(mixed, { name: 'Mixed', urls: ['https://valid.example/page'] });
});

test('rejects all malformed handoff URLs and disallowed schemes', () => {
  const badHandoffs = [
    null,
    undefined,
    '',
    'not a url',
    'https://trail.localhost/open?g=Test&u=https://example.com',
    'ftp://trail.localhost/open?g=Test&u=https://example.com',
    'javascript:alert(1)',
    'http://localhost/open?g=Test&u=https://example.com',
    'http://evil.localhost/open?g=Test&u=https://example.com',
    'http://sub.trail.localhost/open?g=Test&u=https://example.com',
    'http://trail.localhost:8080/open?g=Test&u=https://example.com',
    'http://user:pass@trail.localhost/open?g=Test&u=https://example.com',
    'http://trail.localhost/?g=Test&u=https://example.com',
    'http://trail.localhost/other?g=Test&u=https://example.com',
    'http://trail.localhost/open?u=https://example.com',
    'http://trail.localhost/open?g=&u=https://example.com',
    'http://trail.localhost/open?g=%20%0A%09&u=https://example.com',
    'http://trail.localhost/open?g=One&g=Two&u=https://example.com',
    'http://trail.localhost/open?g=NoLinks',
    'http://trail.localhost/open?g=BadLink&u=javascript:alert(1)',
    'http://trail.localhost/open?g=BadLink&u=data:text/html,hi',
    'http://trail.localhost/open?g=BadLink&u=file:///etc/passwd',
    'http://trail.localhost/open?g=BadLink&u=about:config',
    'http://trail.localhost/open?g=BadLink&u=chrome://settings',
    'http://trail.localhost/open?g=BadLink&u=moz-extension://id/page.html',
    'http://trail.localhost/open?g=BadLink&u=mailto:peter@example.com',
    'http://trail.localhost/open?g=BadLink&u=noteboard://task/123',
    'http://trail.localhost/open?g=BadLink&u=example.com/no-scheme',
    'http://trail.localhost/open?g=Loop&u=http%3A%2F%2Ftrail.localhost%2Fopen%3Fg%3Dx%26u%3Dhttps%3A%2F%2Fa.com',
    'http://trail.localhost/open?g=SubLoop&u=https%3A%2F%2Fa.trail.localhost%2F',
    'http://trail.localhost/open?g=Control&u=https%3A%2F%2Fexample.com%2F%0a',
    `http://trail.localhost/open?g=Huge&u=https://example.com/${'x'.repeat(70000)}`,
  ];
  for (const url of badHandoffs) {
    assert.equal(parseHandoffUrl(url), null, `Expected null for ${String(url).slice(0, 80)}`);
    assert.equal(isHandoffUrl(url), false);
  }
  assert.equal(validateHandoffTargetUrl('ftp://example.com'), null);
  assert.equal(isCapturable('http://trail.localhost/open?g=Task&u=https://example.com', []), false);
});

test('caps excessive link lists at MAX_HANDOFF_LINKS', () => {
  const params = new URLSearchParams({ g: 'Many links' });
  for (let i = 0; i < MAX_HANDOFF_LINKS + 25; i++) {
    params.append('u', `https://example.com/item/${i}`);
  }
  const parsed = parseHandoffUrl(`http://${HANDOFF_HOST}${HANDOFF_PATH}?${params.toString()}`);
  assert.equal(parsed.urls.length, MAX_HANDOFF_LINKS);
  assert.equal(parsed.urls[0], 'https://example.com/item/0');
  assert.equal(parsed.urls[MAX_HANDOFF_LINKS - 1], `https://example.com/item/${MAX_HANDOFF_LINKS - 1}`);
});

test('link cap is a sane 30, counted after invalid and duplicate links are dropped', () => {
  assert.equal(MAX_HANDOFF_LINKS, 30);
  const params = new URLSearchParams({ g: 'Noisy' });
  for (let i = 0; i < 40; i++) {
    params.append('u', 'javascript:alert(1)');
    params.append('u', `https://example.com/n/${i}`);
    params.append('u', `https://example.com/n/${i}`);
  }
  const parsed = parseHandoffUrl(`http://${HANDOFF_HOST}${HANDOFF_PATH}?${params.toString()}`);
  assert.equal(parsed.urls.length, 30);
  assert.equal(new Set(parsed.urls).size, 30);
  assert.equal(parsed.urls[29], 'https://example.com/n/29');
});

test('links with user:pass@ are dropped (NoteBoard nb-287 should stop sending them)', () => {
  assert.equal(validateHandoffTargetUrl('https://user:pass@example.com/'), null);
  assert.equal(validateHandoffTargetUrl('https://user@example.com/'), null);
  assert.equal(validateHandoffTargetUrl('https://:pass@example.com/'), null);
  assert.equal(
    parseHandoffUrl('http://trail.localhost/open?g=Creds&u=https%3A%2F%2Fu%3Ap%40example.com%2F'),
    null,
  );
});

test('isTrailLocalhostUrl matches every trail.localhost address, malformed handoffs included', () => {
  const yes = [
    'http://trail.localhost/open?g=Test&u=https://example.com',
    'http://trail.localhost/open?g=Bad&u=javascript:alert(1)',
    'http://trail.localhost/open',
    'http://trail.localhost/',
    'http://trail.localhost/other?x=1',
    'https://trail.localhost/open?g=Test&u=https://example.com',
    'http://trail.localhost:8080/open?g=Test',
    'http://user:pass@trail.localhost/open?g=Test',
    'http://TRAIL.LOCALHOST/open',
    'http://sub.trail.localhost/open?g=Test',
    `http://trail.localhost/open?g=Huge&u=https://example.com/${'x'.repeat(70000)}`,
  ];
  for (const url of yes) assert.equal(isTrailLocalhostUrl(url), true, url.slice(0, 80));
  const no = [
    null, undefined, '', 'not a url',
    'http://localhost/open', 'http://evil.localhost/open', 'http://trail.localhost.example.com/open',
    'http://nottrail.localhost/open', 'https://example.com/?u=http://trail.localhost/open',
  ];
  for (const url of no) assert.equal(isTrailLocalhostUrl(url), false, String(url));
});

test('isOutsideOpenedHandoffTab accepts only fresh tabs with no opener', () => {
  const url = 'http://trail.localhost/open?g=T&u=https%3A%2F%2Fexample.com%2F';
  // Fresh tab opened by another app: Chrome reports '', Firefox about:blank.
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: '' }, url), true);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1 }, url), true);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'about:blank' }, url), true);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'about:newtab' }, url), true);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'chrome://newtab/' }, url), true);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url }, url), true, 'already reporting the pending handoff address');

  // window.open / target=_blank: has an opener, or a page was seen creating it.
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: '', openerTabId: 7 }, url), false);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'about:blank', openerTabId: 0 }, url), false);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: '' }, url, { pageOpened: true }), false);
  // Earlier history: a page navigating itself or an existing tab, or a redirect.
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'https://evil.example/' }, url), false);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'http://trail.localhost/' }, url), false);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'http://trail.localhost/open?g=Other&u=https://a.example' }, url), false);
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'about:blank#x' }, url), false);
  // Firefox can report about:blank mid-navigation for a page navigating itself:
  // the worker's own record of an earlier committed page still rejects it.
  assert.equal(isOutsideOpenedHandoffTab({ id: 1, url: 'about:blank' }, url, { hasHistory: true }), false);
  // No tab at all (closed already).
  assert.equal(isOutsideOpenedHandoffTab(null, url), false);
  assert.equal(isOutsideOpenedHandoffTab(undefined, url), false);
});

// ---------- Worker integration ----------

test('creates workspace, opens links in tab group, closes handoff tab after creating tabs, deletes history, and never fetches', async () => {
  const h = createHarness({
    paused: true,
    lastCaptureAt: Date.now() - 2 * 60 * 60 * 1000, // stale enough that auto-return would trigger without lastCaptureAt refresh
  });
  const listener = h.chrome.webNavigation.onBeforeNavigate.listeners[0];
  assert.ok(listener, 'webNavigation.onBeforeNavigate listener must be registered');
  assert.deepEqual(JSON.parse(JSON.stringify(listener.filter)), {
    url: [{ hostEquals: 'trail.localhost' }, { hostSuffix: '.trail.localhost' }],
  });

  const handoffUrl =
    'http://trail.localhost/open?g=Visa+Application&u=https%3A%2F%2Fgov.example%2Fchecklist&u=https%3A%2F%2Fgov.example%2Ffees';
  const res = await h.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url: handoffUrl });
  assert.equal(res.ok, true);
  assert.equal(res.created, true);
  assert.equal(res.journeyName, 'Visa Application');

  assert.equal(h.calls.fetches.length, 0, 'Must never fetch the handoff URL');
  assert.deepEqual(h.calls.updatedTabs[0], { id: 10, url: 'about:blank' }, 'Handoff tab is sent to about:blank first');
  assert.ok(h.calls.deletedHistory.includes(handoffUrl), 'Must delete handoff URL from history');
  assert.equal(h.tabs.has(10), false, 'Handoff tab must be closed');
  assert.deepEqual(
    h.calls.createdTabs.map((t) => [t.url, t.active]),
    [
      ['https://gov.example/checklist', true],
      ['https://gov.example/fees', false],
    ],
  );
  // Creating tabs before removing tab 10 keeps single-tab Firefox windows alive.
  const removeIdx = h.calls.tabRemoveOrderVsCreate.indexOf('remove:10');
  assert.ok(removeIdx > h.calls.tabRemoveOrderVsCreate.indexOf('create:11'));

  const journey = await h.db.get('journeys', res.journeyId);
  assert.equal(journey.name, 'Visa Application');
  assert.equal(h.local.activeJourneyId, journey.id);
  assert.equal(h.local.paused, false);
  assert.ok(Date.now() - h.local.lastCaptureAt < 5000);

  const group = h.groups.get(res.groupId);
  assert.equal(group.title, 'Visa Application');
  assert.equal(group.collapsed, false);
  for (const tid of res.tabIds) {
    assert.equal(h.tabs.get(tid).groupId, res.groupId);
  }

  // Navigating to one of the opened links commits into the new workspace (never auto-returns to Scratch).
  const tracked = await h.worker.handleNavigation({
    tabId: res.tabIds[0],
    url: 'https://gov.example/checklist',
    transitionType: 'typed',
  });
  assert.equal(tracked, true);
  assert.equal(h.local.activeJourneyId, journey.id);
  const node = await h.db.getOneByIndex('nodes', 'byJourneyUrl', [journey.id, 'https://gov.example/checklist']);
  assert.ok(node);

  // Late history.onVisited event for the handoff URL is also purged at once.
  const prevHistoryDeletes = h.calls.deletedHistory.length;
  await h.chrome.history.onVisited.fire({ url: handoffUrl });
  assert.equal(h.calls.deletedHistory.length, prevHistoryDeletes + 1);
});

test('reopens active workspace, reuses open link tabs in its group, and expands its collapsed group', async () => {
  const h = createHarness({
    active: 'other',
    journeys: [
      { id: 'scratch', name: 'Scratch', kind: 'scratch', status: 'active', createdAt: 1 },
      { id: 'other', name: 'Other Work', status: 'active', createdAt: 10 },
      { id: 'existing', name: 'Existing Task', status: 'active', createdAt: 20 },
    ],
    groups: {
      40: { windowId: 1, title: 'Other Work', color: 'blue', collapsed: false },
      50: { windowId: 1, title: 'Existing Task', color: 'green', collapsed: true },
    },
    session: {
      wsGroups: { '1:other': 40, '1:existing': 50 },
      tabState: { 20: { nodeId: 'n-existing', url: 'https://example.com/already' } },
    },
    nodes: [
      { id: 'n-existing', journeyId: 'existing', url: 'https://example.com/already', host: 'example.com', visits: [] },
    ],
    tabs: [
      { id: 10, url: 'about:blank', active: true, windowId: 1, groupId: -1, incognito: false },
      { id: 19, url: 'https://other.example/', active: false, windowId: 1, groupId: 40, incognito: false },
      { id: 20, url: 'https://example.com/already', active: false, windowId: 1, groupId: 50, incognito: false },
    ],
  });

  const url =
    'http://trail.localhost/open?g=Existing+Task&u=https%3A%2F%2Fexample.com%2Falready&u=https%3A%2F%2Fexample.com%2Fnew-page';
  const res = await h.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url });
  assert.equal(res.reopened, true);
  assert.equal(res.journeyId, 'existing');
  assert.equal(res.groupId, 50);
  assert.equal(h.local.activeJourneyId, 'existing');
  assert.equal(h.calls.createdTabs.length, 1, 'Already-open link in the workspace must not be duplicated');
  assert.equal(h.calls.createdTabs[0].url, 'https://example.com/new-page');
  assert.equal(h.tabs.get(20).groupId, 50);
  assert.equal(h.tabs.get(h.calls.createdTabs[0].id).groupId, 50);
  assert.equal(h.groups.get(50).collapsed, false);
  assert.equal(h.groups.get(40).collapsed, true);
  assert.equal(h.tabs.has(10), false);
});

test('reopens an archived workspace while preserving its closing note', async () => {
  const h = createHarness({
    tabs: [{ id: 10, url: 'about:blank', active: true, windowId: 1, groupId: -1, incognito: false }],
  });
  const url = 'http://trail.localhost/open?g=Archived+Task&u=https%3A%2F%2Fexample.com%2Frevisited';
  const res = await h.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url });
  assert.equal(res.reopened, true);
  assert.equal(res.journeyId, 'archived');
  const resumed = await h.db.get('journeys', 'archived');
  assert.equal(resumed.archivedAt, null);
  assert.equal(resumed.closingNote, 'Done earlier.');
  assert.equal(h.local.activeJourneyId, 'archived');
  assert.equal(h.calls.createdTabs[0].url, 'https://example.com/revisited');
});

test('ignores malformed handoffs and subframes without creating workspaces or touching tabs, but cleans history', async () => {
  const h = createHarness();
  assert.equal(
    await h.worker.handleHandoffNavigation({
      tabId: 10,
      frameId: 0,
      url: 'http://trail.localhost/open?g=Bad&u=javascript:alert(1)',
    }),
    false,
  );
  assert.equal(
    await h.worker.handleHandoffNavigation({
      tabId: 10,
      frameId: 1,
      url: 'http://trail.localhost/open?g=Iframe&u=https://example.com',
    }),
    false,
  );
  assert.equal(h.calls.createdTabs.length, 0);
  assert.equal(h.calls.removedTabs.length, 0);
  assert.equal(h.calls.updatedTabs.length, 0);
  assert.deepEqual(h.calls.deletedHistory, [
    'http://trail.localhost/open?g=Bad&u=javascript:alert(1)',
    'http://trail.localhost/open?g=Iframe&u=https://example.com',
  ]);
  assert.equal(h.tabs.has(10), true);
  assert.equal((await h.db.getAll('journeys')).length, 3);

  // The history.onVisited fallback removes malformed and other trail.localhost
  // addresses too, and leaves everything else alone.
  const before = h.calls.deletedHistory.length;
  for (const url of [
    'http://trail.localhost/open?g=NoLinks',
    'http://trail.localhost/',
    'http://trail.localhost:8080/open?g=Test&u=https://example.com',
    'http://sub.trail.localhost/x',
    'https://example.com/',
    'http://localhost:3000/',
  ]) {
    await h.chrome.history.onVisited.fire({ url });
  }
  assert.deepEqual(h.calls.deletedHistory.slice(before), [
    'http://trail.localhost/open?g=NoLinks',
    'http://trail.localhost/',
    'http://trail.localhost:8080/open?g=Test&u=https://example.com',
    'http://sub.trail.localhost/x',
  ]);
});

test('web-page-opened or web-page-navigated handoff tabs only get their history cleaned', async () => {
  const url = 'http://trail.localhost/open?g=Hijack&u=https%3A%2F%2Fevil.example%2F1&u=https%3A%2F%2Fevil.example%2F2';
  const scenarios = [
    ['window.open (opener set)', { id: 10, url: 'about:blank', openerTabId: 3, active: true, windowId: 1, groupId: -1, incognito: false }, false],
    ['page navigated its own tab', { id: 10, url: 'https://evil.example/', active: true, windowId: 1, groupId: -1, incognito: false }, false],
    ['noopener link seen by onCreatedNavigationTarget', { id: 10, url: '', active: true, windowId: 1, groupId: -1, incognito: false }, true],
  ];
  for (const [label, tab, viaCreatedTarget] of scenarios) {
    const h = createHarness({
      tabs: [{ id: 3, url: 'https://evil.example/', active: false, windowId: 1, groupId: -1, incognito: false }, tab],
    });
    if (viaCreatedTarget) {
      await h.chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 3, sourceFrameId: 0, tabId: 10, url });
    }
    const res = await h.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url });
    assert.equal(res, false, label);
    assert.deepEqual(h.calls.deletedHistory, [url], label);
    assert.equal(h.calls.createdTabs.length, 0, label);
    assert.equal(h.calls.updatedTabs.length, 0, label);
    assert.equal(h.calls.removedTabs.length, 0, label);
    assert.equal(h.local.activeJourneyId, 'scratch', label);
    assert.equal((await h.db.getAll('journeys')).length, 3, label);
  }

  // Firefox: a page that navigates itself can read as about:blank by the time
  // onBeforeNavigate is handled. Its earlier commit (seen by onCommitted, or
  // remembered in storage.session across a worker restart) still rejects it.
  for (const viaSession of [false, true]) {
    const h = createHarness({
      tabs: [{ id: 10, url: 'about:blank', active: true, windowId: 1, groupId: -1, incognito: false }],
      session: viaSession ? { 'hist:10': true } : {},
    });
    if (!viaSession) {
      await h.chrome.webNavigation.onCommitted.fire({ tabId: 10, frameId: 0, url: 'about:blank', transitionType: 'link' });
      await h.chrome.webNavigation.onCommitted.fire({ tabId: 10, frameId: 0, url: 'https://evil.example/', transitionType: 'typed' });
      assert.equal(h.session['hist:10'], true, 'commit of a real page is mirrored to storage.session');
    }
    const res = await h.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url });
    assert.equal(res, false);
    assert.equal(h.calls.createdTabs.length, 0);
    assert.equal(h.calls.updatedTabs.length, 0);
    assert.deepEqual(h.calls.deletedHistory, [url]);
    await h.chrome.tabs.remove(10);
    assert.equal('hist:10' in h.session, false, 'closing the tab forgets it');
  }

  // A fresh tab whose only commit was about:blank is still accepted.
  const fresh = createHarness();
  await fresh.chrome.webNavigation.onCommitted.fire({ tabId: 10, frameId: 0, url: 'about:blank', transitionType: 'link' });
  const ok = await fresh.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url });
  assert.equal(ok.ok, true);
  assert.equal(fresh.calls.createdTabs.length, 2);

  // A handoff tab that is already gone does nothing either.
  const gone = createHarness({ tabs: [] });
  assert.equal(await gone.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url }), false);
  assert.equal(gone.calls.createdTabs.length, 0);
  assert.deepEqual(gone.calls.deletedHistory, [url]);
});

test('works cleanly when tabGroups API is unavailable or when handoff fires in an incognito tab', async () => {
  const noGroups = createHarness({ hasTabGroups: false });
  const r1 = await noGroups.worker.handleHandoffNavigation({
    tabId: 10,
    frameId: 0,
    url: 'http://trail.localhost/open?g=No+Groups&u=https%3A%2F%2Fexample.com%2Fa',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.groupId, null);
  assert.equal(noGroups.calls.createdTabs[0].url, 'https://example.com/a');
  assert.equal(noGroups.tabs.has(10), false);

  const incog = createHarness({
    windows: [
      { id: 1, incognito: false, focused: false, type: 'normal' },
      { id: 2, incognito: true, focused: true, type: 'normal' },
    ],
    tabs: [
      { id: 1, url: 'https://normal.example/', active: true, windowId: 1, groupId: -1, incognito: false },
      { id: 10, url: 'about:blank', active: true, windowId: 2, groupId: -1, incognito: true },
    ],
  });
  const r2 = await incog.worker.handleHandoffNavigation({
    tabId: 10,
    frameId: 0,
    url: 'http://trail.localhost/open?g=From+Private&u=https%3A%2F%2Fexample.com%2Fb',
  });
  assert.equal(r2.ok, true);
  assert.equal(incog.calls.createdTabs[0].windowId, 1, 'Workspace tabs must open in a non-incognito window');
  assert.equal(incog.tabs.has(10), false);
});

test('deduplicates repeated onBeforeNavigate on the same handoff tab and serializes concurrent handoffs', async () => {
  const h = createHarness({
    tabs: [
      { id: 10, url: 'about:blank', active: true, windowId: 1, groupId: -1, incognito: false },
      { id: 11, url: '', active: false, windowId: 1, groupId: -1, incognito: false },
    ],
  });
  const url = 'http://trail.localhost/open?g=Shared+Task&u=https%3A%2F%2Fexample.com%2Fone';
  const [first, dup] = await Promise.all([
    h.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url }),
    h.worker.handleHandoffNavigation({ tabId: 10, frameId: 0, url }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(dup, false);
  assert.equal(h.calls.createdTabs.length, 1);

  // A second tab with the same workspace name reuses the workspace rather than creating a duplicate.
  const url2 = 'http://trail.localhost/open?g=Shared+Task&u=https%3A%2F%2Fexample.com%2Ftwo';
  const second = await h.worker.handleHandoffNavigation({ tabId: 11, frameId: 0, url: url2 });
  assert.equal(second.journeyId, first.journeyId);
  assert.equal(second.reopened, true);
  const matchingJourneys = (await h.db.getAll('journeys')).filter((j) => j.name === 'Shared Task');
  assert.equal(matchingJourneys.length, 1);
});

(async () => {
  for (const { name, fn } of cases) {
    await fn();
    console.log(`PASS: ${name}`);
  }
  console.log(`${cases.length} handoff checks passed.`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
