// Research Trail — follow a MyWorkspaces focus (Firefox only).
//
// MyWorkspaces, a Mac focus app, says over native messaging which sites the
// current focus allows; we hide the tabs it doesn't and show them again
// afterwards. Nothing here can start or end a focus or allow a site, and nothing
// is sent back, except the list task-pages.js sends if the user has switched
// that on. MyWorkspaces' own gate covers whatever can't be hidden.
//
// The rule that matters most is never to lose a tab. Every tab we hide goes in
// a journal in storage.local *before* it's hidden, and stays there until we've
// seen it visible again:
//   hidden   tab id -> { url, muted }  hidden by us, in this browser session
//   gone     [{ url, muted, at, reopen }]  ours, but its tab id is no longer
//            valid (browser restart, closed window). Session restore brings
//            such a tab back still hidden, under a new id, so it's recognised
//            by address and shown. `reopen` marks tabs whose window was closed
//            during a focus: they were out of sight, so they're opened again.
//   pages    [{ id, url, at }]  tabs we opened ourselves to keep windows open
//            (guardWindows). Each has a one-off address, so it's never confused
//            with a new tab page someone opened or pinned. `id` is null while
//            the tab isn't known to be open.
// Tabs hidden by anyone else are never in the journal and never touched.

import { getSettings, saveSettings } from './lib/util.js';
import {
  INACTIVE, parseFocusMessage, isExplicitEnd, isOtherMessage, isUrlAllowed, isSharing, tabsToHide, fallbackTab, webHost,
} from './lib/focus-rules.js';
import { createTaskPages } from './task-pages.js';
import { FOCUS_JOURNAL_KEY, FOCUS_PERMISSIONS, FOCUS_STATE_KEY, canFollowFocus, maySendPages } from './lib/focus-setting.js';

export const HOST = 'com.pdoorlocker.myworkspaces';
const ALARM = 'focus-connect';
const RETRY_MS = 3000;
const STEADY_MS = 10000;
const START_MS = 500;
const SETTLE_MS = 60; // coalesces bursts of tab events
const FRESH_MS = 10000; // a restored tab turns hidden within this long of being created
const GONE_MAX = 1000;
const PAGES_MAX = 100;
const GONE_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

export function createFocusFollower(api) {
  const pageUrl = api.runtime.getURL('newtab/newtab.html');
  const BLANK = 'about:blank';
  const warn = (what) => (e) => console.warn(`[Research Trail] focus: ${what}`, e);

  let state = INACTIVE;
  let port = null;
  let retryTimer = null;
  let settleTimer = null;
  let journal = { hidden: {}, gone: [], pages: [] };
  const fresh = new Map(); // tab id -> when it was created
  let browserStarted = false; // as opposed to the extension being updated or switched on

  // ---------- One thing at a time ----------
  let queue = Promise.resolve();
  function enqueue(what, fn) {
    queue = queue.then(fn).catch(warn(what));
    return queue;
  }

  const taskPages = createTaskPages(api, {
    enqueue,
    warn,
    send: (msg) => {
      if (!port) return false;
      try { port.postMessage(msg); return true; } catch { return false; }
    },
    isFocusPage: (tab) => !!pageOf(tab),
  });

  const saveJournal = () => api.storage.local.set({ [FOCUS_JOURNAL_KEY]: journal });
  const ours = (id) => Object.hasOwn(journal.hidden, id);
  const pageOf = (tab) => journal.pages.find((p) => p.id === tab.id && p.url === tab.url);
  const journalEmpty = () => !Object.keys(journal.hidden).length && !journal.gone.length && !journal.pages.length;

  function toGone(id, reopen) {
    const entry = journal.hidden[id];
    delete journal.hidden[id];
    journal.gone.push({ ...entry, at: Date.now(), reopen });
    journal.gone = journal.gone.filter((g) => Date.now() - g.at < GONE_MAX_AGE).slice(-GONE_MAX);
  }

  // ---------- Start ----------

  async function boot() {
    const stored = (await api.storage.local.get(FOCUS_JOURNAL_KEY))[FOCUS_JOURNAL_KEY];
    if (stored) journal = { hidden: stored.hidden || {}, gone: stored.gone || [], pages: stored.pages || [] };
    const { focusBooted } = await api.storage.session.get('focusBooted');
    if (!focusBooted) {
      // Nothing of ours to look for: leave the tabs alone.
      if (!journalEmpty()) await recover();
      await api.storage.session.set({ focusBooted: true });
    }
    await api.storage.session.set({ [FOCUS_STATE_KEY]: INACTIVE });
    await reconcile();
  }

  async function recover() {
    // Tab ids from before a restart mean nothing now. If the browser itself
    // restarted, whether closed windows come back is session restore's job.
    // One of these tells a browser start from an update. Neither fires when
    // the extension is switched back on, so don't wait long.
    await Promise.race([sawStart, new Promise((resolve) => setTimeout(resolve, START_MS))]);
    const tabs = await api.tabs.query({});
    const open = new Set(tabs.map((t) => t.id));
    // A tab that vanished while the extension was off went with its window.
    for (const id of Object.keys(journal.hidden)) toGone(id, !browserStarted && !open.has(Number(id)));
    if (browserStarted) for (const g of journal.gone) g.reopen = false;
    for (const p of journal.pages) p.id = null;
    for (const t of tabs) {
      if (t.hidden || journal.pages.some((p) => p.url === t.url)) fresh.set(t.id, Date.now());
    }
    await saveJournal();
  }

  // ---------- Connection ----------

  async function enabled() {
    if (!(await getSettings()).followFocus) return false;
    return api.permissions.contains({ permissions: FOCUS_PERMISSIONS });
  }

  async function refreshConnection() {
    if (!await enabled()) {
      clearTimeout(retryTimer);
      api.alarms.clear(ALARM);
      const old = port;
      port = null;
      old?.disconnect();
      await apply(INACTIVE, { ended: true });
      return;
    }
    if (port || !api.runtime.connectNative) return;
    // Until we're connected, look again every minute: MyWorkspaces may be
    // installed, or its helper updated, at any time.
    api.alarms.create(ALARM, { periodInMinutes: 1 });
    const p = api.runtime.connectNative(HOST);
    port = p;
    let live = 0; // when it first sent something
    p.onMessage.addListener((msg) => {
      if (p !== port) return;
      if (!live) { live = Date.now(); api.alarms.clear(ALARM); }
      if (isOtherMessage(msg)) {
        enqueue('page message', () => (p === port ? taskPages.message(msg) : null));
        return;
      }
      enqueue('message', () => (p === port ? apply(parseFocusMessage(msg), { ended: isExplicitEnd(msg) }) : null));
    });
    p.onDisconnect.addListener(() => {
      if (p !== port) return;
      port = null;
      taskPages.disconnected();
      api.alarms.create(ALARM, { periodInMinutes: 1 });
      enqueue('disconnect', () => (port ? null : apply(INACTIVE)));
      // A helper that keeps stopping right away waits for the alarm instead.
      if (live && Date.now() - live > STEADY_MS) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => enqueue('reconnect', refreshConnection), RETRY_MS);
      }
    });
  }

  async function apply(next, { ended = false } = {}) {
    const { focusLast = null } = await api.storage.session.get('focusLast');
    // A dropped connection that comes back mid-focus isn't a new start, so it
    // doesn't move anyone off the page they're on.
    const resumed = focusLast && !focusLast.ended && focusLast.sessionID === next.sessionID;
    const starting = next.active && !resumed;
    state = next;
    const last = next.active ? { sessionID: next.sessionID, ended: false }
      : focusLast && { ...focusLast, ended: focusLast.ended || ended };
    await api.storage.session.set({
      focusLast: last,
      // What the new tab page shows.
      [FOCUS_STATE_KEY]: next.active
        ? { active: true, intention: next.intention, endsAt: next.endsAt } : INACTIVE,
    });
    await reconcile({ starting });
    await taskPages.focus(next, { ended });
  }

  // ---------- Hiding and showing ----------

  // Bring the tab strip in line with `state`. Safe to run at any time.
  async function reconcile({ starting = false } = {}) {
    if (!state.active && journalEmpty()) {
      fresh.clear();
      return;
    }
    let { tabs, windowIds } = await look();
    await syncJournal(tabs);

    if (starting) {
      for (const windowId of windowIds) {
        const inWindow = tabs.filter((t) => t.windowId === windowId);
        const active = inWindow.find((t) => t.active);
        if (!active || isUrlAllowed(active.url, state) || isSharing(active)) continue;
        const target = fallbackTab(inWindow, state, ours);
        if (target) await api.tabs.update(target.id, { active: true }).catch(warn('switch tab'));
        else await openPage(windowId, pageUrl, true);
      }
      ({ tabs } = await look());
      await syncJournal(tabs);
    }

    const normal = tabs.filter((t) => windowIds.has(t.windowId));
    const hide = tabsToHide(normal, state);
    await show(tabs.filter((t) => ours(t.id) && t.hidden && !hide.has(t.id)));

    const toHide = normal.filter((t) => hide.has(t.id) && !t.hidden);
    await guardWindows(normal, hide);
    if (toHide.length) await hideTabs(toHide);
    await muteHidden();

    if (!state.active) {
      await closePages();
      await reopenLost(windowIds);
    }
  }

  // Tabs outside private windows, and the normal windows among them.
  async function look() {
    const [tabs, windows] = await Promise.all([
      api.tabs.query({}), api.windows.getAll({ windowTypes: ['normal'] }),
    ]);
    return {
      tabs: tabs.filter((t) => !t.incognito),
      windowIds: new Set(windows.filter((w) => !w.incognito).map((w) => w.id)),
    };
  }

  // Match the journal to what's really there.
  async function syncJournal(tabs) {
    const byId = new Map(tabs.map((t) => [t.id, t]));
    let changed = false;
    for (const id of Object.keys(journal.hidden)) {
      const tab = byId.get(Number(id));
      const entry = journal.hidden[id];
      if (!tab) continue; // just closed: onRemoved, which knows how, is on its way
      if (!tab.hidden) {
        // Someone picked it from the tab list, or it was pinned.
        await unmute(tab, entry);
        delete journal.hidden[id];
        changed = true;
      } else if (webHost(tab.url) && tab.url !== entry.url) {
        entry.url = tab.url;
        changed = true;
      }
    }
    for (const [id, at] of fresh) {
      const tab = byId.get(id);
      if (tab?.hidden && !ours(id)) {
        const i = journal.gone.findIndex((g) => g.url === tab.url);
        if (i >= 0) {
          const [{ url, muted }] = journal.gone.splice(i, 1);
          journal.hidden[id] = { url, muted };
          changed = true;
        }
      }
      // A reopened window brings the tabs we added along.
      const page = tab && journal.pages.find((p) => p.id === null && p.url === tab.url);
      if (page) {
        page.id = id;
        changed = true;
      }
      if (!tab || Date.now() - at > FRESH_MS) fresh.delete(id);
    }
    if (changed) await saveJournal();
  }

  async function hideTabs(tabs) {
    if (!api.tabs.hide) return;
    // Journal first: if we're stopped right after hiding, they're still ours.
    for (const t of tabs) journal.hidden[t.id] = { url: t.url, muted: false };
    await saveJournal();
    const ids = tabs.map((t) => t.id);
    try {
      await api.tabs.hide(ids);
    } catch {
      // One of them closed meanwhile, which fails the whole call.
      for (const id of ids) await api.tabs.hide(id).catch(() => {});
    }
    for (const id of ids) {
      const tab = await api.tabs.get(id).catch(() => null);
      if (tab && !tab.hidden) delete journal.hidden[id];
    }
    await saveJournal();
  }

  async function show(tabs) {
    if (!tabs.length) return;
    if (api.tabs.show) {
      const ids = tabs.map((t) => t.id);
      try {
        await api.tabs.show(ids);
      } catch {
        for (const id of ids) await api.tabs.show(id).catch(warn('show tab'));
      }
    } else {
      // The permission was taken away while tabs were hidden. Firefox also
      // shows a tab when it's selected, so select each one and go back.
      const back = await api.tabs.query({ active: true });
      for (const t of tabs) await api.tabs.update(t.id, { active: true }).catch(warn('show tab'));
      for (const t of back) await api.tabs.update(t.id, { active: true }).catch(() => {});
    }
    // Forget only the ones that are visible again.
    for (const { id } of tabs) {
      const tab = await api.tabs.get(id).catch(() => null);
      if (!tab || tab.hidden) continue;
      await unmute(tab, journal.hidden[id]);
      delete journal.hidden[id];
    }
    await saveJournal();
  }

  async function muteHidden() {
    if (!state.active) return;
    for (const [id, entry] of Object.entries(journal.hidden)) {
      if (entry.muted) continue;
      const tab = await api.tabs.get(Number(id)).catch(() => null);
      if (!tab?.hidden || !tab.audible || tab.mutedInfo?.muted) continue;
      entry.muted = true;
      await saveJournal();
      await api.tabs.update(tab.id, { muted: true }).catch(warn('mute'));
    }
  }

  // Only what we muted, and only if nobody has changed it since.
  async function unmute(tab, entry) {
    if (!entry?.muted || !tab.mutedInfo?.muted || tab.mutedInfo.extensionId !== api.runtime.id) return;
    await api.tabs.update(tab.id, { muted: false }).catch(warn('unmute'));
  }

  // ---------- Keeping windows open ----------
  // Firefox closes a window along with its last *visible* tab, hidden tabs and
  // all. So while a window has hidden tabs, it keeps:
  //  - two visible tabs, or a pinned one, which ⌘W doesn't close. If it has
  //    neither, it gets a pinned new tab page, which shows the intention.
  //  - a visible tab that isn't an extension page: Firefox closes those itself
  //    when their extension is updated or switched off, ours included. If
  //    there's none, it gets a pinned blank tab.

  async function openPage(windowId, base, active) {
    const page = { id: null, url: `${base}#focus-${crypto.randomUUID()}`, at: Date.now() };
    journal.pages = journal.pages.filter((p) => p.id !== null || Date.now() - p.at < GONE_MAX_AGE).slice(-PAGES_MAX);
    journal.pages.push(page);
    await saveJournal();
    const tab = await api.tabs.create({ windowId, url: page.url, pinned: true, active }).catch(warn('open focus page'));
    if (tab) page.id = tab.id;
    else journal.pages.splice(journal.pages.indexOf(page), 1);
    await saveJournal();
  }

  async function guardWindows(tabs, hide) {
    const hiding = tabs.filter((t) => hide.has(t.id) && (!t.hidden || ours(t.id)));
    for (const windowId of new Set(hiding.map((t) => t.windowId))) {
      const visible = tabs.filter((t) => t.windowId === windowId && !t.hidden && !hide.has(t.id));
      if (!visible.some((t) => !t.url?.startsWith('moz-extension:'))) {
        await openPage(windowId, BLANK, false);
        continue;
      }
      if (visible.length > 1 || visible.some((t) => t.pinned)) continue;
      if (visible[0] && pageOf(visible[0])) {
        await api.tabs.update(visible[0].id, { pinned: true }).catch(warn('pin focus page'));
      } else {
        await openPage(windowId, pageUrl, false);
      }
    }
  }

  // Tidy up our own pages. One that's in use (selected, or taken somewhere
  // else) is only unpinned.
  async function closePages() {
    const open = journal.pages.filter((p) => p.id !== null);
    if (!open.length) return;
    // Closed ones stay listed: Reopen Closed Window can bring them back.
    journal.pages = journal.pages.filter((p) => p.id === null);
    for (const { id, url } of open) {
      const tab = await api.tabs.get(id).catch(() => null);
      if (!tab) continue;
      const visible = await api.tabs.query({ windowId: tab.windowId, hidden: false });
      if (!tab.active && tab.url === url && visible.length > 1) await api.tabs.remove(id).catch(() => {});
      else if (tab.pinned) await api.tabs.update(id, { pinned: false }).catch(() => {});
    }
    await saveJournal();
  }

  // Tabs that were hidden in a window that got closed.
  async function reopenLost(windowIds) {
    if (!windowIds.size) return; // no window to put them in yet
    const lost = journal.gone.filter((g) => g.reopen);
    if (!lost.length) return;
    const last = await api.windows.getLastFocused().catch(() => null);
    const windowId = windowIds.has(last?.id) ? last.id : [...windowIds][0];
    for (const g of lost) {
      const tab = await api.tabs.create({ windowId, url: g.url, active: false, discarded: true }).catch(warn('reopen tab'));
      // Stays in `gone`: Reopen Closed Window would still bring it back hidden.
      if (tab) g.reopen = false;
    }
    await saveJournal();
  }

  // ---------- Events ----------

  function settle() {
    settleTimer ??= setTimeout(() => {
      settleTimer = null;
      enqueue('update tabs', () => reconcile());
    }, SETTLE_MS);
  }

  let started;
  const sawStart = new Promise((resolve) => { started = resolve; });
  api.runtime.onStartup.addListener(() => { browserStarted = true; started(); });
  api.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === 'update' || reason === 'install') started();
  });
  api.tabs.onCreated.addListener((tab) => { fresh.set(tab.id, Date.now()); settle(); });
  api.tabs.onUpdated.addListener((tabId, change) => {
    if (['url', 'pinned', 'hidden', 'audible', 'sharingState', 'splitViewId'].some((k) => k in change)) settle();
  });
  api.tabs.onActivated.addListener(settle);
  api.tabs.onAttached.addListener(settle);
  api.tabs.onRemoved.addListener((tabId, { isWindowClosing }) => {
    enqueue('tab closed', async () => {
      fresh.delete(tabId);
      const page = journal.pages.find((p) => p.id === tabId);
      if (page) Object.assign(page, { id: null, at: Date.now() });
      if (ours(tabId)) toGone(tabId, isWindowClosing);
      else if (!page) return;
      await saveJournal();
    });
    settle();
  });
  api.windows.onCreated.addListener(settle);
  api.alarms.onAlarm.addListener(({ name }) => { if (name === ALARM) enqueue('reconnect', refreshConnection); });
  api.storage.onChanged.addListener((changes, area) => {
    const c = area === 'local' && changes.settings;
    if (c && !!c.oldValue?.followFocus !== !!c.newValue?.followFocus) enqueue('setting', refreshConnection);
  });
  api.permissions.onAdded.addListener(() => enqueue('permissions', refreshConnection));
  api.permissions.onRemoved.addListener(() => enqueue('permissions', async () => {
    // Off means off: granting them again later shouldn't switch it back on.
    if ((await getSettings()).rememberPages && !await maySendPages(api)) await saveSettings({ rememberPages: false });
    if (await api.permissions.contains({ permissions: FOCUS_PERMISSIONS })) return;
    if ((await getSettings()).followFocus) await saveSettings({ followFocus: false, rememberPages: false });
    await refreshConnection();
  }));

  enqueue('start', () => boot());
  enqueue('remembered pages', () => taskPages.boot());
  enqueue('connect', refreshConnection);

  return {
    removeTaskPages: (what) => enqueue('delete remembered pages', () => taskPages.remove(what)),
    idle: async () => { let q; do { q = queue; await q; } while (q !== queue); },
  };
}

const follower = globalThis.chrome?.runtime?.id && canFollowFocus(chrome) ? createFocusFollower(chrome) : null;

// For the list in settings: { task, id } for one page, { task } for all of a
// task's, {} for everything.
export const removeTaskPages = async (what) => { await follower?.removeTaskPages(what); };
