// Hiding tabs during a MyWorkspaces focus, against a small fake Firefox: what
// gets hidden, and above all that every tab comes back.
// Run: node tests/focus-tabs.mjs
import assert from 'node:assert/strict';
import { createFocusFollower, HOST } from '../extension/focus-tabs.js';

const ID = 'research-trail@peterdurlacher.com';
const PAGE = 'moz-extension://trail/newtab/newtab.html';
const YES = 'https://example.com/', NO = 'https://no.test/', NO2 = 'https://nope.test/';
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function event() {
  const fns = [];
  return { addListener: (f) => fns.push(f), fire: (...a) => { for (const f of fns) f(...a); } };
}

function firefox({ tabs = [], local = {}, session = {}, granted = true, follow = true, windows = [{ id: 1 }], started = null } = {}) {
  let clock = 1000, nextId = 100;
  const b = { ports: [], sent: [], removed: [], created: [], windows, granted, tabs: [], local: { settings: { followFocus: follow }, ...clone(local) }, session: clone(session) };
  const mk = (t) => ({ id: nextId++, windowId: 1, url: 'about:blank', active: false, pinned: false, hidden: false, incognito: false,
    audible: false, mutedInfo: { muted: false }, splitViewId: -1, lastAccessed: clock++, ...t });
  b.tabs = tabs.map(mk);
  const get = (id) => { const t = b.tabs.find((x) => x.id === id); if (!t) throw new Error(`Invalid tab ID: ${id}`); return t; };
  const ev = { created: event(), updated: event(), activated: event(), attached: event(), removed: event(), win: event(),
    alarm: event(), changed: event(), installed: event(), startup: event(), added: event(), revoked: event() };
  const set = (t, patch) => { Object.assign(t, patch); ev.updated.fire(t.id, clone(patch), clone(t)); };
  const activate = (t) => {
    for (const x of b.tabs) if (x.windowId === t.windowId) x.active = false;
    t.active = true; t.lastAccessed = clock++;
    if (t.hidden) set(t, { hidden: false });
    ev.activated.fire({ tabId: t.id, windowId: t.windowId });
  };
  const area = (name) => ({
    get: async (k) => (k in b[name] ? { [k]: clone(b[name][k]) } : {}),
    set: async (o) => { for (const [k, v] of Object.entries(o)) { const oldValue = b[name][k]; b[name][k] = clone(v); ev.changed.fire({ [k]: { oldValue, newValue: clone(v) } }, name); } },
  });
  const ids = (x) => { const list = [x].flat(); list.forEach(get); return list.map(get); };
  const api = {
    runtime: { id: ID, getURL: (p) => `moz-extension://trail/${p}`, onInstalled: ev.installed, onStartup: ev.startup,
      connectNative: (host) => {
        assert.equal(host, HOST);
        const port = { onMessage: event(), onDisconnect: event(), open: true, postMessage: (m) => b.sent.push(m), disconnect() { this.open = false; } };
        b.ports.push(port); return port;
      } },
    storage: { local: area('local'), session: area('session'), onChanged: ev.changed },
    permissions: { contains: async () => b.granted, onAdded: ev.added, onRemoved: ev.revoked },
    alarms: { create() {}, clear: async () => {}, onAlarm: ev.alarm },
    windows: { getAll: async () => clone(b.windows), getLastFocused: async () => clone(b.windows[0]), onCreated: ev.win },
    tabs: {
      calls: 0,
      onCreated: ev.created, onUpdated: ev.updated, onActivated: ev.activated, onAttached: ev.attached, onRemoved: ev.removed,
      query: async (q) => { api.tabs.calls++; return clone(b.tabs.filter((t) => Object.entries(q).every(([k, v]) => t[k] === v))); },
      get: async (id) => clone(get(id)),
      hide: async (x) => ids(x).filter((t) => !t.hidden && !t.active && !t.pinned && !t.sharingState).map((t) => { t.hiddenBy = ID; set(t, { hidden: true }); return t.id; }),
      show: async (x) => { for (const t of ids(x)) if (t.hidden) set(t, { hidden: false }); },
      update: async (id, p) => {
        const t = get(id);
        if ('muted' in p) set(t, { mutedInfo: { muted: p.muted, reason: 'extension', extensionId: ID } });
        if ('pinned' in p) set(t, { pinned: p.pinned });
        if (p.active) activate(t);
      },
      create: async (o) => { const { active, ...rest } = o; const t = mk(rest); b.tabs.push(t); b.created.push(clone(t)); ev.created.fire(clone(t)); if (active) activate(t); return clone(t); },
      remove: async (id) => { get(id); b.removed.push(id); b.tabs = b.tabs.filter((t) => t.id !== id); ev.removed.fire(id, { isWindowClosing: false }); },
    },
  };
  globalThis.chrome = api; // lib/util.js reads settings through the global
  const follower = createFocusFollower(api);
  if (started === 'browser') ev.startup.fire();
  else if (started) ev.installed.fire({ reason: started });
  Object.assign(b, {
    api, ev, activate: (id) => activate(get(id)), navigate: (id, url) => set(get(id), { url }), set: (id, p) => set(get(id), p),
    settle: async () => { for (let i = 0; i < 3; i++) { await wait(70); await follower.idle(); } },
    port: () => b.ports.at(-1),
    send: async (m) => { b.port().onMessage.fire(m); await b.settle(); },
    hidden: () => b.tabs.filter((t) => t.hidden).map((t) => t.id),
    closeWindow: (id) => { const gone = b.tabs.filter((t) => t.windowId === id); b.tabs = b.tabs.filter((t) => t.windowId !== id); b.windows = b.windows.filter((w) => w.id !== id); for (const t of gone) ev.removed.fire(t.id, { isWindowClosing: true }); return gone; },
    restoreTab: (t) => { const n = mk({ ...t, id: nextId++ }); b.tabs.push(n); ev.created.fire(clone(n)); return n.id; },
  });
  return b;
}

const focus = (over = {}) => ({ v: 1, type: 'focus', active: true, sessionID: 's1', intention: 'Write', endsAt: null, mode: 'allowList', domains: ['example.com'], allow: [], allowExact: [], ...over });
const isOurs = (url, base) => url.startsWith(`${base}#focus-`) && url.length > base.length + 30;
const END = { v: 1, type: 'focus', active: false };
const start = async (opts) => { const b = firefox({ started: 'install', ...opts }); await b.settle(); return b; };
const test = async (name, fn) => { await fn(); console.log(`ok: ${name}`); };
const basic = () => [{ id: 1, url: YES, active: true }, { id: 2, url: YES }, { id: 3, url: NO }, { id: 4, url: NO2, pinned: true }, { id: 5, url: NO, hidden: true }];

await test('hides what is not allowed, shows only that again, sends nothing', async () => {
  const b = await start({ tabs: [...basic(), { id: 6, url: NO, incognito: true }, { id: 7, url: 'about:config' }] });
  await b.send(focus());
  assert.deepEqual(b.hidden(), [3, 5]);
  await b.send(END);
  assert.deepEqual(b.hidden(), [5], 'a tab someone else hid stays hidden');
  assert.deepEqual(b.sent, []); assert.deepEqual(b.removed, []); assert.deepEqual(b.created, []);
  assert.deepEqual(b.local.focusTabs.hidden, {});
});

await test('disconnect, unreadable message and setting off each show everything', async () => {
  const b = await start({ tabs: basic() });
  await b.send(focus());
  b.port().onDisconnect.fire(); await b.settle();
  assert.deepEqual(b.hidden(), [5]);
  b.ev.alarm.fire({ name: 'focus-connect' }); await b.settle();
  await b.send(focus()); assert.deepEqual(b.hidden(), [3, 5]);
  await b.send(focus({ v: 2 })); assert.deepEqual(b.hidden(), [5]);
  await b.send(focus()); assert.deepEqual(b.hidden(), [3, 5]);
  await b.api.storage.local.set({ settings: { followFocus: false } }); await b.settle();
  assert.deepEqual(b.hidden(), [5]); assert.equal(b.port().open, false);
});

await test('another type of message is ignored: focus, hidden tabs and position stay', async () => {
  const b = await start({ tabs: basic() });
  await b.send(focus({ extra: { new: 1 } }));
  b.navigate(1, NO); await b.settle();
  const before = clone([b.tabs, b.local.focusTabs, b.session]);
  for (const m of [{ v: 1, type: 'sites', domains: ['x.test'] }, { v: 2, type: 'later', active: false }]) await b.send(m);
  assert.deepEqual([b.tabs, b.local.focusTabs, b.session], before);
  assert.equal(b.ports.length, 1);
  b.activate(2); await b.settle(); assert.deepEqual(b.hidden(), [1, 3, 5], 'the focus is still followed');
  await b.send({ v: 1, type: 'focus', active: false, reason: 'break' }); assert.deepEqual(b.hidden(), [5]);
  await b.send({ v: 1, type: 'sites' }); assert.deepEqual(b.hidden(), [5], 'nor does it start one');
});

await test('unreadable messages and an unknown focus version still show every tab', async () => {
  const b = await start({ tabs: basic() });
  for (const m of [focus({ v: 2 }), focus({ mode: 'new' }), { v: 1 }, { type: 'sites' }, { v: 1, type: 7 }, {}, null, 'text']) {
    await b.send(focus()); assert.deepEqual(b.hidden(), [3, 5]);
    await b.send(m); assert.deepEqual(b.hidden(), [5], JSON.stringify(m));
  }
});

await test('off, or not permitted: never connects', async () => {
  assert.equal((await start({ tabs: basic(), follow: false })).ports.length, 0);
  assert.equal((await start({ tabs: basic(), granted: false })).ports.length, 0);
});

await test('start on a page that is not allowed: latest allowed tab, else the focus page', async () => {
  const b = await start({ windows: [{ id: 1 }, { id: 2 }], tabs: [{ id: 1, url: YES }, { id: 2, url: YES }, { id: 3, url: NO, active: true }, { id: 4, url: NO, windowId: 2, active: true }] });
  await b.send(focus());
  assert.equal(b.tabs.find((t) => t.windowId === 1 && t.active).id, 2);
  const page = b.tabs.find((t) => t.windowId === 2 && t.active);
  assert.ok(isOurs(page.url, PAGE)); assert.equal(page.pinned, true);
  const blank = b.tabs.find((t) => t.windowId === 2 && isOurs(t.url, 'about:blank'));
  assert.equal(blank.pinned, true, 'a tab that outlives the extension');
  assert.deepEqual(b.hidden(), [3, 4]);
  assert.equal(b.session.focusState.intention, 'Write');
  await b.send(END);
  assert.deepEqual(b.hidden(), []);
  assert.equal(b.tabs.find((t) => t.id === page.id).pinned, false, 'the page in use stays, unpinned');
  assert.equal(b.tabs.some((t) => t.id === blank.id), false, 'the blank tab goes');
});

await test('a page that turns unapproved while active waits until it is left', async () => {
  const b = await start({ tabs: basic() });
  await b.send(focus());
  b.navigate(1, NO); await b.settle();
  assert.equal(b.tabs.find((t) => t.id === 1).active, true); assert.deepEqual(b.hidden(), [3, 5]);
  await b.send(focus({ allow: ['x.test'] }));
  assert.equal(b.tabs.find((t) => t.id === 1).active, true, 'a rule change moves nobody');
  b.activate(2); await b.settle();
  assert.deepEqual(b.hidden(), [1, 3, 5]);
});

await test('new tabs, hidden tabs that navigate, and rule changes are followed', async () => {
  const b = await start({ tabs: basic() });
  await b.send(focus());
  const t = await b.api.tabs.create({ windowId: 1 });
  b.navigate(t.id, NO2); await b.settle(); assert.ok(b.hidden().includes(t.id));
  b.navigate(t.id, YES); await b.settle(); assert.ok(!b.hidden().includes(t.id));
  await b.send(focus({ allowExact: ['no.test'] })); assert.deepEqual(b.hidden(), [5]);
});

await test('a dropped connection mid-focus does not move anyone again; a break does', async () => {
  const b = await start({ tabs: basic() });
  await b.send(focus());
  b.navigate(1, NO); await b.settle();
  b.port().onDisconnect.fire(); await b.settle();
  b.ev.alarm.fire({ name: 'focus-connect' }); await b.settle();
  await b.send(focus()); assert.equal(b.tabs.find((t) => t.id === 1).active, true);
  await b.send(END); await b.send(focus()); assert.equal(b.tabs.find((t) => t.id === 1).active, false);
});

await test('a blocked site goes in mode off too, also when it is the active one', async () => {
  const b = await start({ tabs: [{ id: 1, url: YES }, { id: 2, url: NO2 }, { id: 3, url: NO, active: true }] });
  await b.send(focus({ mode: 'off', domains: [], block: ['no.test'] }));
  assert.deepEqual(b.hidden(), [3]); assert.equal(b.tabs.find((t) => t.active).id, 2);
  await b.send(focus({ mode: 'off', domains: [], block: [] })); assert.deepEqual(b.hidden(), []);
});

await test('mutes what it hides, unmutes only its own', async () => {
  const b = await start({ tabs: [{ id: 1, url: YES, active: true }, { id: 2, url: YES }, { id: 3, url: NO, audible: true }, { id: 4, url: NO, audible: true, mutedInfo: { muted: true, reason: 'user' } }, { id: 5, url: NO }] });
  await b.send(focus());
  const muted = () => b.tabs.filter((t) => t.mutedInfo.muted).map((t) => t.id);
  assert.deepEqual(muted(), [3, 4]);
  b.set(5, { audible: true }); await b.settle(); assert.deepEqual(muted(), [3, 4, 5]);
  await b.send(END); assert.deepEqual(muted(), [4]);
});

await test('a window never depends on one closable tab while tabs are hidden', async () => {
  const b = await start({ tabs: [{ id: 1, url: YES, active: true }, { id: 2, url: YES }, { id: 3, url: NO }] });
  await b.send(focus()); assert.equal(b.created.length, 0);
  await b.api.tabs.remove(2); await b.settle();
  assert.equal(b.created.length, 1); assert.equal(b.created[0].pinned, true); assert.ok(isOurs(b.created[0].url, PAGE));
  await b.settle(); assert.equal(b.created.length, 1);
  await b.send(END);
  assert.deepEqual(b.tabs.map((t) => t.id), [1, 3], 'the page we opened is tidied away');
});

const firefoxTab = { windowId: 1, active: false, hidden: false, mutedInfo: { muted: false }, splitViewId: -1 };
const restarted = (b, extra = {}) => ({ local: b.local, tabs: b.tabs.map(({ id, ...t }) => ({ ...t, id: id + 50 })), ...extra });

await test('browser restart: our tabs show, theirs stay hidden', async () => {
  const b = await start({ tabs: basic() });
  await b.send(focus());
  b.tabs.find((t) => t.id === 5).url = 'https://theirs.test/';
  const c = await start(restarted(b, { started: 'browser' }));
  assert.deepEqual(c.hidden(), [55]);
});

await test('when hiding fails, the journal lets go of the tab', async () => {
  const b = await start({ tabs: basic() });
  b.api.tabs.hide = async () => { throw new Error('no'); };
  await b.send(focus()); assert.deepEqual(b.hidden(), [5]); assert.deepEqual(b.local.focusTabs.hidden, {});
});

await test('a window closed mid-focus: its hidden tabs reopen after; restoring it shows them', async () => {
  const b = await start({ windows: [{ id: 1 }, { id: 2 }], tabs: [{ id: 1, url: YES, active: true }, { id: 2, url: YES, windowId: 2, active: true }, { id: 3, url: YES, windowId: 2 }, { id: 4, url: NO, windowId: 2 }] });
  await b.send(focus());
  const closed = b.closeWindow(2); await b.settle(); assert.equal(b.created.length, 0);
  await b.send(END);
  assert.deepEqual(b.created.map((t) => [t.url, t.windowId, t.discarded]), [[NO, 1, true]]);
  b.windows.push({ id: 2 });
  const id = b.restoreTab(closed.find((t) => t.id === 4)); await b.settle();
  assert.equal(b.tabs.find((t) => t.id === id).hidden, false);
  assert.equal(b.created.length, 1);
});

await test('closed windows are reopened after an update or switching back on, not after a browser restart', async () => {
  const mid = async () => { const b = await start({ windows: [{ id: 1 }, { id: 2 }], tabs: [{ id: 1, url: YES, active: true }, { id: 2, url: YES, windowId: 2, active: true }, { id: 4, url: NO, windowId: 2 }] }); await b.send(focus()); b.closeWindow(2); await b.settle(); return b; };
  assert.equal((await start(restarted(await mid(), { started: 'browser' }))).created.length, 0);
  assert.equal((await start(restarted(await mid(), { started: 'update' }))).created.length, 1);
  const b = await mid(); // switched off, its window lost while it was off, on again: no event tells
  const local = { ...b.local, focusTabs: { hidden: { 77: { url: NO2, muted: false } }, gone: [], pages: [] } };
  const c = firefox({ tabs: [{ id: 1, url: YES, active: true }], local }); await wait(550); await c.settle();
  assert.deepEqual(c.created.map((t) => t.url), [NO2]);
});

const mine = [{ id: 1, url: YES, active: true }, { id: 2, url: YES }, { id: 21, url: PAGE, pinned: true }, { id: 22, url: 'about:blank', pinned: true }, { id: 23, url: PAGE }];
const pinned = (b) => b.tabs.filter((t) => t.pinned).map((t) => t.id);

await test('setting off, nothing in the journal: a pinned New Tab and about:blank are left alone', async () => {
  for (const how of ['browser', 'update', 'install', null]) {
    const b = firefox({ tabs: mine, follow: false, started: how }); await wait(550); await b.settle();
    b.navigate(2, NO); await b.api.tabs.create({ windowId: 1 }); await b.settle();
    assert.deepEqual(b.removed, []); assert.deepEqual(pinned(b), [21, 22]);
    assert.equal(b.api.tabs.calls, 0, 'not even looked at'); assert.equal(b.local.focusTabs, undefined);
  }
});

await test('setting on, nothing in the journal: they are left alone, also through a focus', async () => {
  for (const how of ['browser', 'update']) {
    const b = await start({ tabs: mine, started: how });
    assert.deepEqual(b.removed, []); assert.deepEqual(pinned(b), [21, 22]);
    await b.send(focus()); await b.send(END);
    assert.deepEqual(b.removed, []); assert.deepEqual(pinned(b), [21, 22]);
  }
});

await test('restart with our pages in the journal: exactly those go, not the user\'s', async () => {
  const b = await start({ tabs: [{ id: 1, url: NO, active: true }, { id: 3, url: NO }] });
  await b.send(focus());
  assert.equal(b.local.focusTabs.pages.length, 2);
  b.activate(1); await b.settle(); // neither of our pages is in use
  const open = b.tabs.length;
  for (const how of ['browser', 'update']) {
    const c = await start(restarted({ local: b.local, tabs: [...b.tabs, ...mine.slice(2).map((t) => ({ ...firefoxTab, ...t }))] }, { started: how }));
    assert.equal(c.removed.length, 2, how); assert.equal(c.tabs.length, open + 3 - 2);
    assert.deepEqual(pinned(c), [71, 72]); assert.deepEqual(c.hidden(), []);
    assert.deepEqual(c.local.focusTabs.pages, []);
  }
});

await test('pages listed in the journal but no longer open: nothing is closed in their place', async () => {
  const local = { focusTabs: { hidden: {}, gone: [], pages: [{ id: 21, url: `${PAGE}#focus-x`, at: Date.now() }, { id: 22, url: 'about:blank#focus-y', at: Date.now() }] } };
  const b = await start({ tabs: mine, local, started: 'browser' });
  assert.deepEqual(b.removed, []); assert.deepEqual(pinned(b), [21, 22]);
});

await test('setting off with hidden tabs still in the journal: they come back, nothing closes', async () => {
  const local = { focusTabs: { hidden: { 3: { url: NO, muted: false } }, gone: [], pages: [] } };
  const b = await start({ tabs: [...mine, { id: 53, url: NO, hidden: true }, { id: 54, url: NO2, hidden: true }], local, follow: false, started: 'browser' });
  assert.deepEqual(b.hidden(), [54]); assert.deepEqual(b.removed, []); assert.deepEqual(pinned(b), [21, 22]);
  assert.equal(b.ports.length, 0);
});

await test('a reopened window: our page goes again, a pinned New Tab in it stays', async () => {
  const b = await start({ windows: [{ id: 1 }, { id: 2 }], tabs: [{ id: 1, url: YES, active: true }, { id: 4, url: NO, windowId: 2, active: true }] });
  await b.send(focus());
  const closed = b.closeWindow(2); await b.settle(); await b.send(END);
  b.windows.push({ id: 2 });
  for (const t of [...closed, { windowId: 2, url: PAGE, pinned: true }]) b.restoreTab({ ...t, active: false });
  b.restoreTab({ windowId: 2, url: YES }); await b.settle();
  assert.deepEqual(b.tabs.filter((t) => t.windowId === 2).map((t) => t.url).sort(), [YES, NO, PAGE].sort());
  assert.deepEqual(b.hidden(), []);
});

await test('a tab someone else hides later is not mistaken for ours', async () => {
  const b = await start({ local: { focusTabs: { hidden: {}, gone: [{ url: NO, muted: false, at: Date.now(), reopen: false }], pages: [] } }, tabs: [{ id: 1, url: YES, active: true }, { id: 3, url: NO }] });
  b.set(3, { hidden: true }); await b.settle(); assert.deepEqual(b.hidden(), [3]);
});

await test('permission taken away mid-focus: tabs still come back, setting goes off', async () => {
  const b = await start({ tabs: basic() });
  await b.send(focus());
  b.granted = false; delete b.api.tabs.hide; delete b.api.tabs.show; b.ev.revoked.fire({ permissions: ['tabHide'] }); await b.settle();
  assert.deepEqual(b.hidden(), [5]); assert.equal(b.tabs.find((t) => t.active).id, 1); assert.equal(b.local.settings.followFocus, false);
});
process.exit(0);
