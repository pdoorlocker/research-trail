// Pages remembered for MyWorkspaces tasks: what is stored, sent and dropped.
// Pure functions, no browser APIs, so tests/task-pages.mjs runs them as they
// are. The contract with MyWorkspaces: launch-board/review/mw-68/contract.md.
//
// MyWorkspaces only ever gets a page's random id, site and title. Its address
// stays here. All of it lives under one storage.local key (TASK_PAGES_KEY):
//   tasks    [{ task, name, used, pages: [{ id, url, title }] }]  pages the user
//            chose to keep. `task` is MyWorkspaces' own key; `name` is the
//            intention they were last kept under, for the list in settings.
//   live     { sessionID, task, name, at, pages: [{ id, url, title, ms }] } or
//            null: pages looked at in the running focus.
//   pending  [{ ...live, sent }]  lists of ended focuses, until the user answers.
//   opened   [{ sessionID, at }]  focuses whose pages were already opened.

import { isCapturable } from './util.js';
import { webHost } from './focus-rules.js';

const HOUR = 60 * 60 * 1000;
export const PENDING_MAX_AGE = 24 * HOUR;
export const OPENED_MAX_AGE = 48 * HOUR;
export const TASK_MAX_AGE = 90 * 24 * HOUR;
export const PAGES_MAX = 50;
export const TITLE_MAX = 200;
export const LOOK_MS = 2000; // flicking past a tab isn't looking at it
const MESSAGE_MAX = 60000; // bytes; the helper drops anything over 64 KB

const SECRET = /token|code|session|auth|key|sig|password|secret|ticket/i;

export const emptyStore = () => ({ tasks: [], live: null, pending: [], opened: [] });

export function readStore(stored) {
  const list = (v) => (Array.isArray(v) ? v : []);
  return { tasks: list(stored?.tasks), live: stored?.live || null, pending: list(stored?.pending), opened: list(stored?.opened) };
}

export const isEmptyStore = (s) => !s.tasks.length && !s.live && !s.pending.length && !s.opened.length;

// The address we keep: no user name, password or fragment, and no query at all
// if any parameter looks like a secret. Null for anything but a web page.
export function storedAddress(url) {
  if (!webHost(url)) return null;
  const u = new URL(url);
  u.username = '';
  u.password = '';
  u.hash = '';
  // Some servers separate parameters with ";" as well.
  const names = u.search.slice(1).split(/[&;]/).flatMap((part) => [...new URLSearchParams(part).keys()]);
  if (names.some((name) => SECRET.test(name))) u.search = '';
  return u.href;
}

// Whether a tab's page may be noted at all.
export function isNotable(tab, blocklist) {
  if (!tab || tab.incognito || !webHost(tab.url)) return false;
  const u = new URL(tab.url);
  u.hostname = u.hostname.replace(/\.$/, ''); // "mail.example." is mail.example
  return isCapturable(u.href, blocklist);
}

// Plain text, at most 200 characters. A page without a title, or one still
// loading, has its address as the tab's title: that must not get out, so it
// counts as no title.
export function cleanTitle(title, url) {
  if (typeof title !== 'string') return '';
  const text = title.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  const bare = (s) => {
    let t = s;
    try { t = decodeURI(s); } catch { /* not an encoded address */ }
    return t.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
  };
  if (/^(https?|file|view-source):/i.test(text)) return '';
  const t = bare(text).replace(/(…|\.\.\.)$/, '');
  const host = webHost(url)?.replace(/^www\./, '');
  if (host && (t === host || (t.startsWith(host) && /^([/?#]|:\d)/.test(t.slice(host.length))))) return '';
  if (/^[^\s/]+\.[^\s/]+\/\S*$/.test(t)) return ''; // another spelling of it, or where it came from
  if (text.length <= TITLE_MAX) return text;
  return text.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

const isText = (v) => typeof v === 'string' && v !== '';

// { sessionID, task, keep, forget }, or null if it can't be read.
export function parseRemember(msg) {
  if (msg?.v !== 1 || msg.type !== 'remember' || !isText(msg.sessionID) || !isText(msg.task)) return null;
  const { keep, forget = [] } = msg;
  if (![keep, forget].every((l) => Array.isArray(l) && l.every(isText))) return null;
  return { sessionID: msg.sessionID, task: msg.task, keep: new Set(keep), forget: new Set(forget) };
}

export function parseForgetTask(msg) {
  return msg?.v === 1 && msg.type === 'forgetTask' && isText(msg.task) ? msg.task : null;
}

export const pagesOf = (store, task) => store.tasks.find((t) => t.task === task)?.pages || [];

const isFor = (list, { sessionID, task }) => !!list && list.sessionID === sessionID && list.task === task;

// ---------- Changes. Each edits the store it's given. ----------

export function prune(store, now) {
  store.tasks = store.tasks.filter((t) => t.pages.length && now - t.used < TASK_MAX_AGE);
  store.pending = store.pending.filter((p) => now - p.at < PENDING_MAX_AGE);
  store.opened = store.opened.filter((o) => now - o.at < OPENED_MAX_AGE);
  if (store.live && now - store.live.at >= PENDING_MAX_AGE) store.live = null;
}

// A focus with a task is running. Coming back from a break, or from a lost
// connection, carries on with the same list.
export function begin(store, { sessionID, task, intention }, now) {
  if (store.live && !isFor(store.live, { sessionID, task })) finish(store);
  if (!task) return;
  if (!store.live) {
    const i = store.pending.findIndex((p) => isFor(p, { sessionID, task }));
    const { sent, ...before } = i >= 0 ? store.pending.splice(i, 1)[0] : { pages: [] };
    store.live = { sessionID, task, name: intention, pages: before.pages };
  }
  store.live.at = now;
  const known = store.tasks.find((t) => t.task === task);
  if (known) known.used = now;
}

// Add foreground time to a page of the running focus.
export function note(store, { url, title, ms }, now, newId = () => crypto.randomUUID()) {
  if (!store.live) return;
  let page = store.live.pages.find((p) => p.url === url);
  if (!page) {
    const { task } = store.live;
    const waiting = store.pending.filter((p) => p.task === task).flatMap((p) => p.pages);
    const kept = [...pagesOf(store, task), ...waiting].find((p) => p.url === url);
    page = { id: kept?.id || newId(), url, title: kept?.title || '', ms: 0 };
    store.live.pages.push(page);
  }
  page.ms += ms;
  if (title) page.title = title;
  store.live.at = now;
}

// The running focus is over: its list waits for the user's answer. The 24
// hours count from when the focus was last seen running.
export function finish(store) {
  const { live } = store;
  store.live = null;
  if (!live) return;
  const pages = live.pages.filter((p) => p.ms >= LOOK_MS).sort((a, b) => b.ms - a.ms).slice(0, PAGES_MAX);
  if (pages.length) store.pending.push({ ...live, pages, sent: false });
}

export function pagesMessage({ sessionID, task, pages }) {
  const msg = {
    v: 1, type: 'pages', sessionID, task,
    pages: pages.map(({ id, url, title }) => ({ id, host: webHost(url), title: title || webHost(url) })),
  };
  while (new TextEncoder().encode(JSON.stringify(msg)).length > MESSAGE_MAX) msg.pages.pop();
  return msg;
}

// The user's answer. Safe to apply twice: the second time the list is gone, so
// nothing can be added. A page remembered earlier goes only if it's in `forget`.
export function answer(store, { sessionID, task, keep, forget }, now) {
  const i = store.pending.findIndex((p) => isFor(p, { sessionID, task }));
  if (i >= 0) {
    const [list] = store.pending.splice(i, 1);
    const kept = list.pages.filter((p) => keep.has(p.id) && !forget.has(p.id));
    if (kept.length) {
      let entry = store.tasks.find((t) => t.task === task);
      if (!entry) store.tasks.push(entry = { task, pages: [] });
      entry.name = list.name;
      entry.used = now;
      const old = new Set(kept.map((p) => p.url));
      entry.pages = [...entry.pages.filter((p) => !old.has(p.url)), ...kept.map(({ id, url, title }) => ({ id, url, title }))];
    }
  }
  const entry = store.tasks.find((t) => t.task === task);
  if (entry) entry.pages = entry.pages.filter((p) => !forget.has(p.id));
  store.tasks = store.tasks.filter((t) => t.pages.length);
}

export function forgetTask(store, task) {
  store.tasks = store.tasks.filter((t) => t.task !== task);
  store.pending = store.pending.filter((p) => p.task !== task);
  if (store.live?.task === task) store.live = null;
}

// Deleted by hand in settings: one page of a task, or a whole task.
export function removePages(store, task, id) {
  if (!id) { forgetTask(store, task); return; }
  const without = (list) => { list.pages = list.pages.filter((p) => p.id !== id); };
  for (const list of [...store.tasks, ...store.pending, store.live]) if (list?.task === task) without(list);
  store.tasks = store.tasks.filter((t) => t.pages.length);
  store.pending = store.pending.filter((p) => p.pages.length);
}
