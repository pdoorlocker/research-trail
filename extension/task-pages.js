// Research Trail — remember a MyWorkspaces task's pages (Firefox only, its own
// setting, off by default). The browser side of lib/task-pages.js, run by
// focus-tabs.js.
//
// While a focus with a task runs, this notes which pages are in front and for
// how long. When it ends, MyWorkspaces gets each page's id, site and title, and
// the user picks there what to keep. Next time, MyWorkspaces asks by id for the
// ones to open. Addresses never leave this file's storage.local entry, and none
// of it is part of a Research Trail workspace.

import { getSettings } from './lib/util.js';
import { isUrlAllowed } from './lib/focus-rules.js';
import { TASK_PAGES_KEY, maySendPages } from './lib/focus-setting.js';
import {
  answer, begin, cleanTitle, emptyStore, finish, forgetTask, isEmptyStore, isNotable, note, pagesMessage, pagesOf,
  parseForgetTask, parseRemember, prune, readStore, removePages, storedAddress,
} from './lib/task-pages.js';

const ALARM = 'task-pages';
const TICK_MS = 15000;
const SENT_MS = 2000; // a connection lost this soon after sending may not have delivered
const LOADING_MS = 300;
const LOADING_TRIES = 10;

// `enqueue` is focus-tabs.js's queue: everything async here runs in it, one at
// a time, and reads the store afresh. `send` says whether there was a
// connection to send on.
export function createTaskPages(api, { enqueue, warn, send, isFocusPage }) {
  let state = { active: false };
  let watching = false; // a focus with a task is running and the setting is on
  let front = null; // { url, title } of the page in front, `url` as stored
  let since = 0;
  let times = new Map(); // stored address -> { title, ms } not yet saved
  let ticker = null;
  let lastSent = null; // { sessionID, task, at }
  let triedOpening = { sessionID: null, tries: 0 };

  const load = async () => readStore((await api.storage.local.get(TASK_PAGES_KEY))[TASK_PAGES_KEY]);
  const settings = async () => {
    const s = await getSettings();
    return { on: !!(s.followFocus && s.rememberPages) && await maySendPages(api), blocklist: s.blocklist };
  };

  // Load, change, tidy, save.
  async function change(fn) {
    const store = await load();
    const wasEmpty = isEmptyStore(store);
    fn(store);
    prune(store, Date.now());
    if (isEmptyStore(store)) {
      if (wasEmpty) return store;
      await api.storage.local.remove(TASK_PAGES_KEY);
      api.alarms.clear(ALARM);
    } else {
      await api.storage.local.set({ [TASK_PAGES_KEY]: store });
      if (wasEmpty) api.alarms.create(ALARM, { periodInMinutes: 60 });
    }
    return store;
  }

  async function boot() {
    const store = await change(() => {});
    if (!isEmptyStore(store)) api.alarms.create(ALARM, { periodInMinutes: 60 });
    if (!(await settings()).on) await drop();
  }

  // Switched off: nothing noted may stay behind. What the user chose to keep
  // does, until it's deleted or expires.
  const drop = () => change((store) => { store.live = null; store.pending = []; });

  // ---------- Noting ----------

  // Credit the page in front with the time since the last look. Called straight
  // from the browser's events, so time spent in the queue doesn't count.
  function tick() {
    const now = Date.now();
    if (front) {
      const page = times.get(front.url) || { ms: 0 };
      // A gap longer than the ticker's means the Mac was asleep.
      page.ms += Math.max(0, Math.min(now - since, TICK_MS * 2));
      page.title = front.title || page.title;
      times.set(front.url, page);
    }
    since = now;
  }

  function look() {
    if (!watching) return;
    tick();
    enqueue('look at page', async () => {
      const next = watching ? await inFront() : null;
      tick();
      front = next;
    });
  }

  async function inFront() {
    const windows = await api.windows.getAll({ windowTypes: ['normal'] });
    const win = windows.find((w) => w.focused && !w.incognito);
    if (!win) return null;
    const [tab] = await api.tabs.query({ active: true, windowId: win.id });
    if (!isNotable(tab, (await settings()).blocklist) || !isUrlAllowed(tab.url, state)) return null;
    const url = storedAddress(tab.url);
    // Until a page has loaded, the title can still be the last page's.
    return { url, title: tab.status === 'loading' ? '' : cleanTitle(tab.title, tab.url) };
  }

  function addTimes(store) {
    const seen = times;
    times = new Map();
    for (const [url, page] of seen) note(store, { url, ...page }, Date.now());
  }

  function watch(on) {
    watching = on;
    if (on) {
      ticker ??= setInterval(() => {
        tick();
        enqueue('save pages', () => (watching ? change(addTimes) : null));
      }, TICK_MS);
      return;
    }
    clearInterval(ticker);
    ticker = null;
    front = null;
    times = new Map();
  }

  // ---------- The focus ----------

  // `ended`: MyWorkspaces said so. Otherwise the connection was lost and the
  // focus may still be running: keep the list and wait.
  async function focus(next, { ended }) {
    tick();
    state = next;
    if (!(await settings()).on) {
      watch(false);
      await drop();
      return;
    }
    await change((store) => {
      addTimes(store);
      if (next.active) begin(store, next, Date.now());
      else if (ended) finish(store);
    });
    watch(next.active && !!next.task);
    look();
    await sendWaiting();
    await open();
  }

  async function sendWaiting() {
    const { blocklist } = await settings();
    await change((store) => {
      for (const list of store.pending) {
        if (list.sent) continue;
        // The user may have blocked a site since.
        list.pages = list.pages.filter((p) => isNotable(p, blocklist));
        if (!list.pages.length || !send(pagesMessage(list))) continue;
        list.sent = true;
        lastSent = { sessionID: list.sessionID, task: list.task, at: Date.now() };
      }
      store.pending = store.pending.filter((p) => p.pages.length);
    });
  }

  function disconnected() {
    const last = lastSent;
    lastSent = null;
    if (!last || Date.now() - last.at > SENT_MS) return;
    enqueue('send again', () => change((store) => {
      for (const p of store.pending) if (p.sessionID === last.sessionID && p.task === last.task) p.sent = false;
    }));
  }

  async function message(msg) {
    // Deleting is always fine, whatever the setting.
    const gone = parseForgetTask(msg);
    if (gone) {
      await change((store) => forgetTask(store, gone));
      return;
    }
    const reply = parseRemember(msg);
    if (reply && (await settings()).on) await change((store) => answer(store, reply, Date.now()));
  }

  // ---------- Opening ----------

  // Open the pages the user ticked, once per focus.
  async function open() {
    const { active, sessionID, task } = state;
    if (!active || !task || !state.open?.length || !(await settings()).on) return;
    const store = await load();
    if (store.opened.some((o) => o.sessionID === sessionID)) return;

    const windows = (await api.windows.getAll({ windowTypes: ['normal'] })).filter((w) => !w.incognito);
    if (!windows.length) return; // tried again when there is one
    const tabs = (await api.tabs.query({})).filter((t) => !t.incognito);
    // A tab that has only just begun to load doesn't say yet what it is.
    if (triedOpening.sessionID !== sessionID) triedOpening = { sessionID, tries: 0 };
    if (tabs.some((t) => t.status === 'loading' && t.url === 'about:blank') && triedOpening.tries++ < LOADING_TRIES) {
      setTimeout(() => enqueue('open pages', open), LOADING_MS);
      return;
    }

    // Written down first: stopping halfway mustn't open them all again.
    await change((s) => { s.opened.push({ sessionID, at: Date.now() }); });

    const there = new Set(tabs.map((t) => storedAddress(t.url)));
    const pages = state.open.map((id) => pagesOf(store, task).find((p) => p.id === id))
      .filter((p) => p && !there.has(p.url) && isUrlAllowed(p.url, state));
    const last = await api.windows.getLastFocused().catch(() => null);
    const windowId = windows.some((w) => w.id === last?.id) ? last.id : windows[0].id;
    const current = tabs.find((t) => t.active && t.windowId === windowId);
    let select = !!current && isFocusPage(current);
    for (const { url, title } of pages) {
      // In the background they load when picked, like restored tabs.
      const how = select ? { active: true } : { active: false, discarded: true, ...(title && { title }) };
      const tab = await api.tabs.create({ windowId, url, ...how }).catch(warn('open remembered page'));
      if (tab) select = false;
    }
  }

  // ---------- Events ----------

  api.tabs.onActivated.addListener(look);
  api.tabs.onRemoved.addListener(look);
  api.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (tab?.active && ['url', 'title', 'status'].some((k) => k in info)) look();
  });
  api.windows.onFocusChanged.addListener(look);
  api.windows.onCreated.addListener(() => {
    if (state.active && state.open?.length) enqueue('open pages', open);
  });
  api.alarms.onAlarm.addListener(({ name }) => { if (name === ALARM) enqueue('tidy pages', () => change(() => {})); });
  api.storage.onChanged.addListener((changes, area) => {
    const c = area === 'local' && changes.settings;
    if (c && !!c.oldValue?.rememberPages !== !!c.newValue?.rememberPages) {
      enqueue('remember setting', () => focus(state, { ended: false }));
    }
  });

  return {
    boot, focus, message, disconnected,
    remove: ({ task, id }) => change((store) => {
      times = new Map(); // or it would be noted again with the next save
      if (task) { removePages(store, task, id); return; }
      Object.assign(store, { ...emptyStore(), opened: store.opened });
    }),
  };
}
