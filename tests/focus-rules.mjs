// MyWorkspaces focus rules: message parsing, host matching, and which tabs to
// hide or switch to. Run: node tests/focus-rules.mjs
import assert from 'node:assert/strict';
import {
  INACTIVE, fallbackTab, isExplicitEnd, isOtherMessage, isUrlAllowed, normalizeHost, parseFocusMessage, tabsToHide,
} from '../extension/lib/focus-rules.js';

const test = (name, fn) => { fn(); console.log(`ok: ${name}`); };
const msg = (over = {}) => ({
  v: 1, type: 'focus', active: true, sessionID: 's1', intention: 'Write', endsAt: '2026-12-22T15:00:00Z',
  mode: 'allowList', domains: ['example.com'], allow: ['always.example'], allowExact: ['www.once.example'], ...over,
});
const rules = (over) => parseFocusMessage(msg(over));

let nextId = 1;
const tab = (url, over = {}) => ({ id: nextId++, url, active: false, pinned: false, hidden: false, splitViewId: -1, ...over });

test('a valid message is read', () => {
  const s = rules();
  assert.equal(s.active, true);
  assert.equal(s.intention, 'Write');
  assert.equal(s.endsAt, Date.parse('2026-12-22T15:00:00Z'));
  assert.equal(rules({ endsAt: null }).endsAt, null);
  assert.equal(rules({ somethingNew: 1 }).active, true);
});

test('anything unreadable counts as no focus', () => {
  const bad = [null, undefined, 'x', 7, [], {}, msg({ v: 2 }), msg({ v: '1' }), msg({ type: 'other' }),
    msg({ active: 'true' }), msg({ active: 1 }), msg({ sessionID: undefined }), msg({ mode: 'denyList' }),
    msg({ mode: undefined }), msg({ domains: undefined }), msg({ domains: 'example.com' }), msg({ domains: [3] }),
    msg({ allow: null }), msg({ block: null }), msg({ block: 'x.test' }), msg({ block: ['bad host'] }), msg({ allowExact: {} }), msg({ domains: ['exa mple.com'] }), msg({ domains: [''] }),
    msg({ domains: ['*.example.com'] }), msg({ domains: ['example.com/path'] })];
  for (const m of bad) assert.deepEqual(parseFocusMessage(m), INACTIVE, JSON.stringify(m));
});

test('only a plain inactive message is an explicit end', () => {
  assert.equal(isExplicitEnd({ v: 1, type: 'focus', active: false }), true);
  assert.equal(isExplicitEnd({ v: 2, type: 'focus', active: false }), false);
  assert.equal(isExplicitEnd(msg({ mode: 'nope' })), false);
  assert.equal(isExplicitEnd(null), false);
});

test('another type of message is recognised; focus and broken ones are not', () => {
  for (const m of [{ v: 1, type: 'sites' }, { v: 2, type: 'sites', active: false, domains: 7 }]) assert.equal(isOtherMessage(m), true, JSON.stringify(m));
  for (const m of [msg(), msg({ v: 2 }), { v: 1, type: 'focus' }, { type: 'sites' }, { v: 'x', type: 'sites' }, { v: 1 },
    { v: 1, type: '' }, { v: 1, type: 5 }, { v: 1, type: null }, {}, [], null, undefined, 'sites', 3]) assert.equal(isOtherMessage(m), false, JSON.stringify(m));
});

test('unknown extra fields on a focus message change nothing', () => {
  assert.deepEqual(rules({ remember: ['a.test'], task: { id: 1 }, version: 9 }), rules());
  assert.equal(isExplicitEnd({ v: 1, type: 'focus', active: false, reason: 'break' }), true);
});

test('hosts are normalized', () => {
  assert.equal(normalizeHost(' Example.COM. '), 'example.com');
  assert.equal(normalizeHost('::1'), '::1');
  assert.equal(normalizeHost('[::1]'), '::1');
  assert.equal(normalizeHost('bücher.example'), 'xn--bcher-kva.example');
  assert.equal(normalizeHost('a.b:8080'), null);
});

test('allow list: the domain and its subdomains, not lookalikes', () => {
  const s = rules();
  for (const u of ['https://example.com/', 'http://a.b.example.com:8080/x?y', 'https://EXAMPLE.com./']) {
    assert.equal(isUrlAllowed(u, s), true, u);
  }
  for (const u of ['https://notexample.com/', 'https://example.com.evil.test/', 'https://evil.test/example.com',
    'https://example.com@evil.test/', 'https://com/']) assert.equal(isUrlAllowed(u, s), false, u);
});

test('block list: listed domains go, the rest stay', () => {
  const s = rules({ mode: 'blockList' });
  assert.equal(isUrlAllowed('https://www.example.com/', s), false);
  assert.equal(isUrlAllowed('https://other.test/', s), true);
});

test('allow covers subdomains, allowExact one host, in both modes', () => {
  const s = rules();
  assert.equal(isUrlAllowed('https://meet.always.example/', s), true);
  assert.equal(isUrlAllowed('https://www.once.example/a', s), true);
  assert.equal(isUrlAllowed('https://once.example/', s), false);
  assert.equal(isUrlAllowed('https://x.www.once.example/', s), false);
  const b = rules({ mode: 'blockList', domains: ['example'], allow: ['always.example'] });
  assert.equal(isUrlAllowed('https://always.example/', b), true);
  assert.equal(isUrlAllowed('https://never.example/', b), false);
});

test('off, inactive and pages that are not http(s) always stay', () => {
  assert.equal(isUrlAllowed('https://evil.test/', rules({ mode: 'off' })), true);
  assert.equal(isUrlAllowed('https://evil.test/', INACTIVE), true);
  for (const u of ['about:blank', 'about:config', 'moz-extension://abc/x.html', 'file:///tmp/a', 'data:text/html,x', '', undefined]) {
    assert.equal(isUrlAllowed(u, rules({ domains: [] })), true, String(u));
  }
});

test('block hides in every mode, but gives way to allow and allowExact', () => {
  for (const mode of ['off', 'blockList', 'allowList']) {
    const s = rules({ mode, domains: ['listed.test'], block: ['never.example', 'listed.test', 'always.example', 'once.example'] });
    assert.equal(isUrlAllowed('https://never.example/', s), false, mode);
    assert.equal(isUrlAllowed('https://a.b.never.example/x', s), false, mode);
    assert.equal(isUrlAllowed('https://listed.test/', s), false, `${mode}: even when the mode's list has it`);
    assert.equal(isUrlAllowed('https://always.example/', s), true, mode);
    assert.equal(isUrlAllowed('https://www.once.example/', s), true, mode);
    assert.equal(isUrlAllowed('https://once.example/', s), false, mode);
    assert.equal(isUrlAllowed('about:blank', s), true, mode);
  }
  const off = rules({ mode: 'off', block: ['never.example'] });
  assert.equal(isUrlAllowed('https://notnever.example/', off), true);
  assert.equal(isUrlAllowed('https://never.example/', INACTIVE), true);
  const t = [tab('https://never.example/'), tab('https://other.test/')];
  assert.deepEqual([...tabsToHide(t, off)], [t[0].id]);
});

test('a missing block means none', () => {
  assert.deepEqual(rules().block, []);
  assert.deepEqual(rules({ block: [] }).block, []);
  assert.equal(isUrlAllowed('https://example.com/', rules()), true);
});

test('IP addresses match whole, never as a suffix', () => {
  const s = rules({ domains: ['10.0.0.1', '[::1]', 'localhost'] });
  assert.equal(isUrlAllowed('http://10.0.0.1:3000/', s), true);
  assert.equal(isUrlAllowed('http://[::1]:3000/', s), true);
  assert.equal(isUrlAllowed('http://localhost:3000/', s), true);
  assert.equal(isUrlAllowed('http://10.0.0.2/', s), false);
});

test('rules for extension pages are skipped, not an error', () => {
  const s = rules({ domains: ['example.com', 'moz-extension://0000-1111'] });
  assert.equal(s.active, true);
  assert.deepEqual(s.domains, ['example.com']);
});

test('active, pinned and sharing tabs are left alone', () => {
  const no = 'https://no.test/';
  const hide = tab(no);
  const tabs = [hide, tab(no, { active: true }), tab(no, { pinned: true }),
    tab(no, { sharingState: { camera: true } }), tab(no, { sharingState: { microphone: true } }),
    tab(no, { sharingState: { screen: 'Window' } }), tab('https://example.com/')];
  assert.deepEqual([...tabsToHide(tabs, rules())], [hide.id]);
  assert.equal(tabsToHide(tabs, INACTIVE).size, 0);
});

test('a split view goes only when both halves can', () => {
  const both = [tab('https://no.test/', { splitViewId: 1 }), tab('https://nope.test/', { splitViewId: 1 })];
  const half = [tab('https://no.test/', { splitViewId: 2 }), tab('https://example.com/', { splitViewId: 2 })];
  assert.deepEqual([...tabsToHide([...both, ...half], rules())], both.map((t) => t.id));
});

test('the fallback is the most recent allowed tab that is ours to show', () => {
  const old = tab('https://example.com/old', { lastAccessed: 1 });
  const recent = tab('https://example.com/new', { lastAccessed: 2 });
  const theirs = tab('https://example.com/x', { lastAccessed: 9, hidden: true });
  const blocked = tab('https://no.test/', { lastAccessed: 10 });
  assert.equal(fallbackTab([old, recent, theirs, blocked], rules()).id, recent.id);
  assert.equal(fallbackTab([old, recent, theirs, blocked], rules(), (id) => id === theirs.id).id, theirs.id);
  assert.equal(fallbackTab([blocked], rules()), null);
});
