// Parsing and validation for NoteBoard -> Research Trail handoff URLs:
//   http://trail.localhost/open?g=<workspace name>&u=<url>&u=<url>...
//
// Pure module (no browser/DOM globals) so both the background worker and node
// unit tests share the exact same rules.

export const HANDOFF_HOST = 'trail.localhost';
export const HANDOFF_PATH = '/open';
export const MAX_HANDOFF_URL_LENGTH = 65536;
export const MAX_WORKSPACE_NAME_LENGTH = 200;
// The one place the per-handoff link cap lives. NoteBoard tasks rarely carry
// more than a handful of links; anything past this is dropped.
export const MAX_HANDOFF_LINKS = 30;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function normalizeWorkspaceName(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.slice(0, MAX_WORKSPACE_NAME_LENGTH).trim();
}

export function validateHandoffTargetUrl(raw) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let target;
  try {
    target = new URL(trimmed);
  } catch {
    return null;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
  if (!target.hostname) return null;
  if (target.hostname === HANDOFF_HOST || target.hostname.endsWith('.' + HANDOFF_HOST)) {
    return null;
  }
  if (target.username || target.password) return null;
  return target.href;
}

// True for any address on trail.localhost (or a subdomain of it), valid
// handoff or not: every one of them is scrubbed from browser history.
export function isTrailLocalhostUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return host === HANDOFF_HOST || host.endsWith('.' + HANDOFF_HOST);
}

// Addresses a tab shows before it has loaded anything of its own: a tab that
// another app just opened, or the browser's own new-tab page.
const FRESH_TAB_URLS = new Set([
  '',
  'about:blank',
  'about:newtab',
  'about:home',
  'about:privatebrowsing',
  'chrome://newtab/',
  'chrome://new-tab-page/',
  'chrome-search://local-ntp/local-ntp.html',
  'edge://newtab/',
  'brave://newtab/',
]);

export function isFreshTabUrl(rawUrl) {
  return FRESH_TAB_URLS.has(typeof rawUrl === 'string' ? rawUrl : '');
}

// Decides whether a tab about to load a handoff address was opened from
// outside the browser (NoteBoard handing a link to the OS), and may therefore
// act on it. Rejects any tab a web page could have produced:
//  - it has an opener tab (window.open, target=_blank links), or the worker
//    saw a page create it (webNavigation.onCreatedNavigationTarget: pageOpened);
//  - it already shows or showed a page of its own ("earlier history"): a page
//    navigating itself or an existing tab to trail.localhost/open, or a client
//    redirect. hasHistory says the worker saw the tab commit a real page;
//    tab.url covers tabs from before the worker started.
// `tab` is the tabs.Tab as seen at onBeforeNavigate. Chrome reports the last
// committed address ('' for a brand-new tab). Firefox reports 'about:blank'
// for a brand-new tab, but can also report 'about:blank' mid-navigation for a
// page that navigates itself, which is why hasHistory matters.
export function isOutsideOpenedHandoffTab(tab, handoffUrl, { pageOpened = false, hasHistory = false } = {}) {
  if (!tab || typeof tab !== 'object') return false;
  if (pageOpened || hasHistory) return false;
  if (tab.openerTabId != null) return false;
  const current = typeof tab.url === 'string' ? tab.url : '';
  if (FRESH_TAB_URLS.has(current)) return true;
  return typeof handoffUrl === 'string' && current === handoffUrl;
}

export function isHandoffUrl(rawUrl) {
  return parseHandoffUrl(rawUrl) !== null;
}

export function parseHandoffUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > MAX_HANDOFF_URL_LENGTH) {
    return null;
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:') return null;
  if (url.hostname !== HANDOFF_HOST) return null;
  if (url.port !== '' || url.username || url.password) return null;
  if (url.pathname !== HANDOFF_PATH) return null;

  const rawNames = url.searchParams.getAll('g');
  if (rawNames.length !== 1) return null;
  const name = normalizeWorkspaceName(rawNames[0]);
  if (!name) return null;

  const urls = [];
  const seen = new Set();
  for (const rawTarget of url.searchParams.getAll('u')) {
    const valid = validateHandoffTargetUrl(rawTarget);
    if (!valid || seen.has(valid)) continue;
    seen.add(valid);
    urls.push(valid);
    if (urls.length >= MAX_HANDOFF_LINKS) break;
  }
  if (!urls.length) return null;

  return { name, urls };
}
