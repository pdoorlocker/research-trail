// Pages remembered for MyWorkspaces tasks: what is kept, sent and dropped.
// Run: node tests/task-pages.mjs
import assert from 'node:assert/strict';
import {
  PAGES_MAX, TITLE_MAX, answer, begin, cleanTitle, emptyStore, finish, forgetTask, isEmptyStore, isNotable, note,
  pagesMessage, pagesOf, parseForgetTask, parseRemember, prune, readStore, removePages, storedAddress,
} from '../extension/lib/task-pages.js';

const test = (name, fn) => { fn(); console.log(`ok: ${name}`); };
const HOUR = 3600e3, DAY = 24 * HOUR, T = 1e12;
const focus = (sessionID = 's1', task = 't1') => ({ sessionID, task, intention: 'Write' });
const reply = (keep, forget = [], over = {}) => ({ sessionID: 's1', task: 't1', keep: new Set(keep), forget: new Set(forget), ...over });
const ids = (pages) => pages.map((p) => p.id);
let n = 0;
const look = (s, url, ms = 5000, now = T) => note(s, { url, title: `Title ${url}`, ms }, now, () => `id${++n}`);
const ended = (...urls) => { n = 0; const s = emptyStore(); begin(s, focus(), T); urls.forEach((u) => look(s, u)); finish(s); return s; };
const A = 'https://a.test/', B = 'https://b.test/', C = 'https://c.test/';

test('address: scheme, host, port and path; no user name, password or fragment', () => {
  assert.equal(storedAddress('https://me:pw@Docs.Example:8443/a/b?page=2&q=x#token=1'), 'https://docs.example:8443/a/b?page=2&q=x');
  assert.equal(storedAddress('http://a.test'), 'http://a.test/');
  for (const u of ['about:blank', 'file:///etc/hosts', 'moz-extension://x/y', 'data:text/html,x', 'javascript:1', '', undefined]) assert.equal(storedAddress(u), null);
});

test('address: one secret-looking parameter name, in any case, drops the whole query', () => {
  for (const word of ['token', 'code', 'session', 'auth', 'key', 'sig', 'password', 'secret', 'ticket']) {
    for (const name of [word, word.toUpperCase(), `x_${word}_y`, encodeURIComponent(word).replace(/^./, (c) => `%${c.charCodeAt(0).toString(16)}`)]) {
      assert.equal(storedAddress(`https://a.test/p?page=2&${name}=v`), 'https://a.test/p', name);
      assert.equal(storedAddress(`https://a.test/p?${name}`), 'https://a.test/p', name);
      assert.equal(storedAddress(`https://a.test/p?a=1;${name}=v`), 'https://a.test/p', name);
    }
  }
  assert.equal(storedAddress('https://a.test/p?q=token'), 'https://a.test/p?q=token', 'only names count');
});

test('notable: web pages only, not private, not on the blocklist', () => {
  const list = ['mail.example', 'login.test'];
  const ok = (url, over) => isNotable({ url, ...over }, list);
  assert.equal(ok('https://a.test/'), true);
  assert.equal(ok('https://a.test/', { incognito: true }), false);
  for (const u of ['https://mail.example/x', 'https://sub.mail.example/', 'https://mail.example./', 'about:config', 'http://localhost:3000/']) assert.equal(ok(u), false, u);
  assert.equal(isNotable(undefined, list), false);
});

test('titles: plain, at most 200 characters, never the address', () => {
  const url = 'https://www.docs.test/reset?token=abc';
  assert.equal(cleanTitle('  A\n\tpage\u0000 here ', url), 'A page here');
  for (const t of [url, 'www.docs.test/reset?token=abc', 'docs.test/reset?token=abc', 'docs.test', 'docs.test:8080/x', 'docs.test/reset?tok…',
    'http://other.test/x', 'other.test/from?code=1', 'https://a.test/b c', undefined, 7]) assert.equal(cleanTitle(t, url), '', String(t));
  for (const t of ['Docs.test: home', 'TCP/IP basics', 'GitHub - me/site.js', 'docs.testing guide', '100% done']) assert.equal(cleanTitle(t, url), t);
  assert.equal(cleanTitle('x'.repeat(500), url).length, TITLE_MAX);
  assert.equal(cleanTitle(`${'x'.repeat(199)}😀`, url), 'x'.repeat(199), 'no half characters');
});

test('the list: longest in front first, at most 50, no glances, one entry per address', () => {
  const s = emptyStore(); begin(s, focus(), T);
  for (let i = 0; i < 60; i++) look(s, `https://p.test/${i}`, 3000 + i);
  look(s, 'https://glance.test/', 500);
  look(s, 'https://p.test/0', 9000);
  finish(s);
  const { pages } = pagesMessage(s.pending[0]);
  assert.equal(pages.length, PAGES_MAX);
  assert.equal(s.pending[0].pages[0].url, 'https://p.test/0');
  assert.equal(s.pending[0].pages[1].url, 'https://p.test/59');
  assert.ok(!s.pending[0].pages.some((p) => p.url.includes('glance')));
});

test('the message holds id, site and title only', () => {
  const s = ended('https://docs.test/private/path?page=3');
  s.pending[0].pages[0].title = '';
  const msg = pagesMessage(s.pending[0]);
  assert.deepEqual(msg, { v: 1, type: 'pages', sessionID: 's1', task: 't1', pages: [{ id: 'id1', host: 'docs.test', title: 'docs.test' }] });
  const big = { sessionID: 's', task: 't', pages: Array.from({ length: 50 }, (_, i) => ({ id: `${i}`, url: A, title: '\ud800'.repeat(200) })) };
  assert.ok(JSON.stringify(pagesMessage(big)).length < 64 * 1024);
});

test('ids are random, and stay the same for a page the task already has', () => {
  const s = emptyStore(); begin(s, focus(), T);
  note(s, { url: A, title: '', ms: 5000 }, T); note(s, { url: B, title: '', ms: 5000 }, T);
  const [a, b] = ids(s.live.pages);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4/); assert.notEqual(a, b);
  finish(s); answer(s, reply([a]), T);
  begin(s, focus('s2'), T); note(s, { url: A, title: '', ms: 1 }, T); note(s, { url: B, title: '', ms: 1 }, T);
  assert.equal(s.live.pages[0].id, a); assert.notEqual(s.live.pages[1].id, b);
  begin(s, focus('s3', 'other'), T); note(s, { url: A, title: '', ms: 1 }, T);
  assert.notEqual(s.live.pages[0].id, a, 'another task has its own');
});

test('no task: nothing is noted', () => {
  const s = emptyStore(); begin(s, focus('s1', null), T); look(s, A); finish(s);
  assert.ok(isEmptyStore(s));
});

test('a break or lost connection carries on with the same list; a new focus closes it', () => {
  const s = ended(A); s.pending[0].sent = true;
  begin(s, focus(), T + 1); look(s, B); look(s, A);
  assert.equal(s.pending.length, 0); finish(s);
  assert.deepEqual(s.pending[0].pages.map((p) => [p.id, p.ms]), [['id1', 10000], ['id2', 5000]]);
  assert.equal(s.pending[0].sent, false);
  begin(s, focus('s2'), T); look(s, C); begin(s, focus('s3'), T);
  assert.deepEqual(s.pending.map((p) => p.sessionID), ['s1', 's2']); assert.equal(s.live.sessionID, 's3');
});

test('the answer: kept pages stay, the rest go; twice changes nothing', () => {
  const s = ended(A, B, C);
  answer(s, reply(['id1', 'id3'], ['id2']), T);
  assert.deepEqual(ids(pagesOf(s, 't1')), ['id1', 'id3']); assert.equal(s.pending.length, 0); assert.equal(s.tasks[0].name, 'Write');
  const before = structuredClone(s); answer(s, reply(['id1', 'id2', 'id3'], ['id2']), T + 5); assert.deepEqual(s, before);
});

test('the answer: a page remembered before goes only when told to', () => {
  const s = ended(A, B); answer(s, reply(['id1', 'id2']), T);
  begin(s, focus('s2'), T); look(s, A); finish(s);
  answer(s, reply([], [], { sessionID: 's2' }), T); assert.deepEqual(ids(pagesOf(s, 't1')), ['id1', 'id2']);
  answer(s, reply([], ['id2'], { sessionID: 's2' }), T); assert.deepEqual(ids(pagesOf(s, 't1')), ['id1']);
  answer(s, reply([], ['id1'], { sessionID: 's2' }), T); assert.equal(s.tasks.length, 0);
});

test('the answer: wrong session, wrong task or unknown ids keep nothing', () => {
  for (const r of [reply(['id1'], [], { sessionID: 'x' }), reply(['id1'], [], { task: 'x' })]) {
    const s = ended(A); answer(s, r, T); assert.equal(s.tasks.length, 0); assert.equal(s.pending.length, 1);
  }
  const s = ended(A); answer(s, reply(['nope']), T); assert.ok(isEmptyStore(s));
});

test('messages that cannot be read are ignored', () => {
  const ok = { v: 1, type: 'remember', sessionID: 's', task: 't', keep: ['a'], forget: [] };
  assert.deepEqual([...parseRemember(ok).keep], ['a']);
  for (const over of [{ v: 2 }, { type: 'x' }, { sessionID: '' }, { task: 3 }, { keep: 'a' }, { keep: [1] }, { keep: undefined }, { forget: {} }]) assert.equal(parseRemember({ ...ok, ...over }), null);
  assert.equal(parseForgetTask({ v: 1, type: 'forgetTask', task: 't' }), 't');
  for (const m of [null, { v: 1, type: 'forgetTask' }, { v: 2, type: 'forgetTask', task: 't' }, ok]) assert.equal(parseForgetTask(m), null);
});

test('24 hours for an answer, 48 for opened focuses, 90 days for a task', () => {
  const s = ended(A); s.opened.push({ sessionID: 's1', at: T });
  prune(s, T + DAY - 1); assert.equal(s.pending.length, 1);
  prune(s, T + DAY); assert.equal(s.pending.length, 0); assert.equal(s.opened.length, 1);
  prune(s, T + 2 * DAY); assert.ok(isEmptyStore(s));
  begin(s, focus(), T); prune(s, T + DAY); assert.equal(s.live, null, 'a focus Firefox never saw the end of');

  const k = ended(A); answer(k, reply(['id1']), T);
  prune(k, T + 90 * DAY - 1); assert.equal(k.tasks.length, 1);
  begin(k, focus('s2'), T + 80 * DAY); finish(k);
  prune(k, T + 169 * DAY); assert.equal(k.tasks.length, 1, 'using the task starts the 90 days again');
  prune(k, T + 170 * DAY); assert.ok(isEmptyStore(k));
});

test('forgetting a task, and deleting by hand', () => {
  const make = () => { const s = ended(A, B); answer(s, reply(['id1', 'id2']), T); begin(s, focus('s2'), T); look(s, A); finish(s); begin(s, focus('s3'), T); look(s, A); return s; };
  const s = make(); forgetTask(s, 'other'); assert.equal(s.tasks.length, 1);
  forgetTask(s, 't1'); assert.ok(isEmptyStore(s));
  const d = make(); removePages(d, 't1', 'id1');
  assert.deepEqual(ids(pagesOf(d, 't1')), ['id2']); assert.equal(d.pending.length, 0); assert.equal(d.live.pages.length, 0);
  removePages(d, 't1'); assert.ok(isEmptyStore(d));
});

test('a damaged store reads as empty', () => {
  for (const v of [undefined, null, {}, { tasks: 3 }]) assert.ok(isEmptyStore(readStore(v)));
});
