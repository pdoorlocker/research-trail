// MyWorkspaces focus messages (v1) and which tabs they allow. Pure functions:
// no browser APIs, so tests/focus-rules.mjs runs them as they are.
//
//   {"v":1,"type":"focus","active":true,"sessionID":"…","intention":"…","endsAt":"…"|null,
//    "mode":"off|blockList|allowList","domains":[],"block":[],"allow":[],"allowExact":[],
//    "task":"…"|null,"open":["page id"]}
//   {"v":1,"type":"focus","active":false}
//
// `domains`, `block` and `allow` match a domain and its subdomains; `allowExact`
// is one host only. `block` applies in every mode, `off` included, but gives way
// to allow and allowExact. A message we can't read counts as "no focus", which
// shows every tab: the safe way to be wrong. Readable messages of another type
// are ignored (isOtherMessage). `task` and `open` are about remembered pages
// (lib/task-pages.js); a bad value there counts as missing.

export const INACTIVE = Object.freeze({ active: false });

const MODES = ['off', 'blockList', 'allowList'];

// Lowercase host in the form URL.hostname gives it, without IPv6 brackets or a
// trailing dot. Null when the text isn't a plain host.
export function normalizeHost(text) {
  if (typeof text !== 'string') return null;
  let host = text.trim().toLowerCase();
  if (!host || /[\s/\\@?#*%]/.test(host)) return null;
  // A bare IPv6 address needs brackets to parse as a URL host.
  if (host.split(':').length > 2 && !host.startsWith('[')) host = `[${host}]`;
  let url;
  try { url = new URL(`http://${host}/`); } catch { return null; }
  if (url.port) return null;
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '') || null;
}

const isIP = (host) => host.includes(':') || /^\d+(\.\d+){3}$/.test(host);

export function hostMatches(host, domain) {
  return host === domain || (!isIP(domain) && host.endsWith(`.${domain}`));
}

// Host of an http(s) address, or null for every other kind of page.
export function webHost(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

// A list of rules, or null if any entry can't be read. MyWorkspaces also keeps
// rules for extension pages (moz-extension://<id>); those pages always stay
// visible here, so their rules don't matter.
function readHosts(list) {
  if (!Array.isArray(list)) return null;
  const hosts = [];
  for (const entry of list) {
    if (typeof entry === 'string' && /^(moz|chrome)-extension:\/\//i.test(entry.trim())) continue;
    const host = normalizeHost(entry);
    if (!host) return null;
    hosts.push(host);
  }
  return hosts;
}

// A readable message about something else, from a newer MyWorkspaces. It says
// nothing about the focus, so it changes nothing.
export function isOtherMessage(msg) {
  return !!msg && typeof msg === 'object' && Number.isInteger(msg.v)
    && typeof msg.type === 'string' && msg.type !== '' && msg.type !== 'focus';
}

// Fields we don't know are ignored.
export function parseFocusMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.v !== 1 || msg.type !== 'focus' || msg.active !== true) return INACTIVE;
  if (typeof msg.sessionID !== 'string' || !msg.sessionID || !MODES.includes(msg.mode)) return INACTIVE;
  const domains = readHosts(msg.domains);
  const block = msg.block === undefined ? [] : readHosts(msg.block);
  const allow = readHosts(msg.allow);
  const allowExact = readHosts(msg.allowExact);
  if (!domains || !block || !allow || !allowExact) return INACTIVE;
  // Only shown on the new tab page, so a bad value just isn't shown.
  const ends = typeof msg.endsAt === 'string' ? Date.parse(msg.endsAt) : NaN;
  return {
    active: true,
    sessionID: msg.sessionID,
    intention: typeof msg.intention === 'string' ? msg.intention.trim().slice(0, 500) : '',
    endsAt: Number.isNaN(ends) ? null : ends,
    mode: msg.mode,
    domains,
    block,
    allow,
    allowExact,
    task: typeof msg.task === 'string' && msg.task ? msg.task : null,
    open: Array.isArray(msg.open) ? [...new Set(msg.open.filter((id) => typeof id === 'string' && id))] : [],
  };
}

// Whether MyWorkspaces said, in so many words, that there's no focus (as
// opposed to a message we couldn't read).
export function isExplicitEnd(msg) {
  return !!msg && msg.v === 1 && msg.type === 'focus' && msg.active === false;
}

export function isUrlAllowed(url, state) {
  if (!state?.active) return true;
  const host = webHost(url);
  if (!host) return true;
  if (state.allowExact.includes(host) || state.allow.some((d) => hostMatches(host, d))) return true;
  if (state.block.some((d) => hostMatches(host, d))) return false;
  if (state.mode === 'off') return true;
  const listed = state.domains.some((d) => hostMatches(host, d));
  return state.mode === 'blockList' ? !listed : listed;
}

const isSharing = (tab) => {
  const s = tab.sharingState;
  return !!(s && (s.screen || s.camera || s.microphone));
};
export { isSharing };

// Ids of the tabs that should be hidden right now. Firefox can't hide active,
// pinned or sharing tabs, and hides a split view as one unit, so a split view
// is hidden only when none of its tabs has a reason to stay.
export function tabsToHide(tabs, state) {
  if (!state?.active) return new Set();
  const stays = (t) => t.active || t.pinned || isSharing(t) || isUrlAllowed(t.url, state);
  const inSplit = (t) => t.splitViewId != null && t.splitViewId !== -1;
  const keepSplits = new Set(tabs.filter((t) => inSplit(t) && stays(t)).map((t) => t.splitViewId));
  return new Set(tabs
    .filter((t) => !stays(t) && !(inSplit(t) && keepSplits.has(t.splitViewId)))
    .map((t) => t.id));
}

// The tab to switch to when a focus starts on a page it doesn't allow: the most
// recently used allowed one that is visible or that we hid ourselves.
export function fallbackTab(windowTabs, state, isOurs = () => false) {
  return windowTabs
    .filter((t) => !t.active && (!t.hidden || isOurs(t.id)) && isUrlAllowed(t.url, state))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
}
