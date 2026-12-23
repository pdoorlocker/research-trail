// A small fake Firefox for the MyWorkspaces focus tests: tabs, windows, storage
// and the native port, as far as focus-tabs.js and task-pages.js use them.
import assert from 'node:assert/strict';
import { createFocusFollower, HOST } from '../extension/focus-tabs.js';

export const ID = 'research-trail@peterdurlacher.com';
export const PAGE = 'moz-extension://trail/newtab/newtab.html';
export const YES = 'https://example.com/', NO = 'https://no.test/', NO2 = 'https://nope.test/';
export const clone = (v) => (v === undefined ? undefined : structuredClone(v));
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let fired = 0;
function event() {
  const fns = [];
  return { addListener: (f) => fns.push(f), fire: (...a) => { fired++; for (const f of fns) f(...a); } };
}

export function firefox({ tabs = [], local = {}, session = {}, granted = true, data = ['browsingActivity', 'websiteContent'], follow = true, windows = [{ id: 1 }], started = null } = {}) {
  let clock = 1000, nextId = 100;
  const b = { ports: [], sent: [], removed: [], created: [], windows, granted, data, tabs: [], local: { settings: { followFocus: follow }, ...clone(local) }, session: clone(session) };
  const mk = (t) => ({ id: nextId++, windowId: 1, url: 'about:blank', active: false, pinned: false, hidden: false, incognito: false,
    audible: false, mutedInfo: { muted: false }, splitViewId: -1, lastAccessed: clock++, ...t });
  b.tabs = tabs.map(mk);
  const get = (id) => { const t = b.tabs.find((x) => x.id === id); if (!t) throw new Error(`Invalid tab ID: ${id}`); return t; };
  const ev = { created: event(), updated: event(), activated: event(), attached: event(), removed: event(), win: event(), front: event(),
    alarm: event(), changed: event(), installed: event(), startup: event(), added: event(), revoked: event() };
  const set = (t, patch) => { Object.assign(t, patch); ev.updated.fire(t.id, clone(patch), clone(t)); };
  const activate = (t) => {
    for (const x of b.tabs) if (x.windowId === t.windowId) x.active = false;
    t.active = true; t.lastAccessed = clock++;
    if (t.hidden) set(t, { hidden: false });
    ev.activated.fire({ tabId: t.id, windowId: t.windowId });
  };
  const area = (name) => ({
    remove: async (k) => { const oldValue = b[name][k]; delete b[name][k]; ev.changed.fire({ [k]: { oldValue } }, name); },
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
    permissions: { contains: async () => b.granted, getAll: async () => ({ permissions: [], origins: [], ...(b.data && { data_collection: clone(b.data) }) }), onAdded: ev.added, onRemoved: ev.revoked },
    alarms: { create() {}, clear: async () => {}, onAlarm: ev.alarm },
    windows: { getAll: async () => clone(b.windows), getLastFocused: async () => clone(b.windows[0]), onCreated: ev.win, onFocusChanged: ev.front },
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
    // Until a whole round (longer than focus-tabs.js waits after an event) passes without one.
    settle: async () => { let before; do { before = fired; await wait(70); await follower.idle(); } while (fired !== before); },
    port: () => b.ports.at(-1), follower,
    send: async (m) => { b.port().onMessage.fire(m); await b.settle(); },
    hidden: () => b.tabs.filter((t) => t.hidden).map((t) => t.id),
    closeWindow: (id) => { const gone = b.tabs.filter((t) => t.windowId === id); b.tabs = b.tabs.filter((t) => t.windowId !== id); b.windows = b.windows.filter((w) => w.id !== id); for (const t of gone) ev.removed.fire(t.id, { isWindowClosing: true }); return gone; },
    restoreTab: (t) => { const n = mk({ ...t, id: nextId++ }); b.tabs.push(n); ev.created.fire(clone(n)); return n.id; },
  });
  return b;
}
