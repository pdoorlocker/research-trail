// Parsing and validation for NoteBoard -> Research Trail handoff URLs:
//   http://trail.localhost/open?g=<workspace name>&u=<url>&u=<url>...
//
// Pure module (no browser/DOM globals) so both the background worker and node
// unit tests share the exact same rules.

export const HANDOFF_HOST = 'trail.localhost';
export const HANDOFF_PATH = '/open';
export const MAX_HANDOFF_URL_LENGTH = 65536;
export const MAX_WORKSPACE_NAME_LENGTH = 200;
export const MAX_HANDOFF_LINKS = 100;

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
