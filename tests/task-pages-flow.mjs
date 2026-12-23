// Remembering and reopening a MyWorkspaces task's pages, in the fake Firefox.
// Run: node tests/task-pages-flow.mjs
import assert from 'node:assert/strict';
import { firefox, clone, PAGE, YES, NO } from './fake-firefox.mjs';

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const HOUR = 3600e3;

const DOC = 'https://docs.example.com/a?page=2', DOC2 = 'https://example.com/b', MAIL = 'https://mail.google.com/x';
const focus = (over = {}) => ({ v: 1, type: 'focus', active: true, sessionID: 's1', intention: 'Write', endsAt: null, mode: 'off', domains: [], allow: [], allowExact: [], task: 't1', ...over });
const END = { v: 1, type: 'focus', active: false };
const on = { settings: { followFocus: true, rememberPages: true } };
const tab = (id, url, over = {}) => ({ id, url, title: `Title ${id}`, status: 'complete', ...over });
const start = async (opts = {}) => {
  const b = firefox({ started: 'install', windows: [{ id: 1, focused: true }], local: on, ...opts });
  b.pages = () => b.sent.filter((m) => m.type === 'pages');
  b.view = async (id, ms = 5000) => { b.activate(id); await b.settle(); skew += ms; };
  b.drop = async () => { b.port().onDisconnect.fire(); await b.settle(); };
  b.reconnect = async () => { b.ev.alarm.fire({ name: 'focus-connect' }); await b.settle(); };
  await b.settle();
  return b;
};
const tabs = () => [tab(1, YES, { active: true }), tab(2, `${DOC}#part`), tab(3, 'https://user:pw@example.com/b?token=1'), tab(4, MAIL), tab(5, 'about:config')];
const kept = { tasks: [{ task: 't1', name: 'Write', used: realNow(), pages: [{ id: 'p1', url: DOC, title: 'Doc' }, { id: 'p2', url: DOC2, title: 'Two' }, { id: 'p3', url: NO, title: 'No' }] }] };
const keeping = { local: { ...on, taskPages: kept } };
const test = async (name, fn) => { await fn(); console.log(`ok: ${name}`); };

await test('off: nothing is noted, sent, opened or kept, whatever arrives', async () => {
  for (const settings of [{ followFocus: true }, { followFocus: true, rememberPages: false }]) {
    const b = await start({ tabs: tabs(), local: { settings, taskPages: kept } });
    await b.send(focus({ open: ['p1'] })); await b.view(2); await b.view(3); await b.send(END);
    await b.send({ v: 1, type: 'remember', sessionID: 's1', task: 't1', keep: [], forget: ['p1'] });
    assert.deepEqual(b.sent, []); assert.deepEqual(b.created, []);
    assert.deepEqual(b.local.taskPages.tasks, kept.tasks); assert.equal(b.local.taskPages.live, null);
  }
});

await test('a focus with a task: pages looked at are sent at the end, answered, and kept', async () => {
  const b = await start({ tabs: tabs() });
  await b.send(focus());
  skew += 4000; await b.view(2, 9000); await b.view(3, 6000); await b.view(4, 9000); await b.view(5); await b.view(1, 1000);
  assert.deepEqual(b.sent, [], 'nothing before the end');
  await b.send(END);
  const [msg] = b.pages(); assert.equal(b.pages().length, 1);
  assert.deepEqual(msg.pages.map((p) => [p.host, p.title]), [['docs.example.com', 'Title 2'], ['example.com', 'Title 3'], ['example.com', 'Title 1']]);
  assert.deepEqual(Object.keys(msg.pages[0]), ['id', 'host', 'title']);
  assert.ok(!/page=2|\/b|token|pw|mail/.test(JSON.stringify(msg)));
  await b.send({ v: 1, type: 'remember', sessionID: 's1', task: 't1', keep: [msg.pages[0].id, msg.pages[1].id], forget: [msg.pages[2].id] });
  assert.deepEqual(b.local.taskPages.tasks[0].pages.map((p) => p.url), [DOC, DOC2]);
  assert.deepEqual(b.local.taskPages.pending, []);
  assert.deepEqual(b.removed, []); assert.deepEqual(b.hidden(), []);
});

await test('no task, private windows, Firefox in the background, blocked by the focus: not noted', async () => {
  const none = await start({ tabs: tabs() });
  await none.send(focus({ task: null })); await none.view(2); await none.send(END);
  assert.deepEqual(none.sent, []); assert.equal(none.local.taskPages, undefined);

  const priv = await start({ windows: [{ id: 1, focused: true, incognito: true }], tabs: [tab(1, YES, { active: true, incognito: true })] });
  await priv.send(focus()); skew += 9000; await priv.send(END); assert.deepEqual(priv.sent, []);

  const back = await start({ windows: [{ id: 1, focused: false }], tabs: tabs() });
  await back.send(focus()); skew += 9000; await back.send(END); assert.deepEqual(back.sent, []);

  const gate = await start({ tabs: [tab(1, NO, { active: true, sharingState: { screen: 'Window' } })] });
  await gate.send(focus({ block: ['no.test'] })); skew += 9000; await gate.send(END); assert.deepEqual(gate.sent, []);
});

await test('time stops when Firefox leaves the front, and sleep does not count', async () => {
  const b = await start({ tabs: tabs() });
  await b.send(focus()); await b.view(2, 5000);
  b.windows[0].focused = false; b.ev.front.fire(-1); await b.settle(); skew += HOUR;
  b.windows[0].focused = true; b.ev.front.fire(1); await b.settle(); skew += 3 * HOUR;
  await b.send(END);
  const { ms } = b.local.taskPages.pending[0].pages[0];
  assert.ok(ms >= 35000 && ms < 40000, String(ms));
});

await test('a page still loading has no title yet: its address is never sent as one', async () => {
  const b = await start({ tabs: tabs() });
  await b.send(focus());
  b.set(1, { url: 'https://example.com/reset?token=zzz', title: 'example.com/reset?token=zzz', status: 'loading' }); await b.settle(); skew += 5000;
  await b.send(END);
  assert.ok(!JSON.stringify(b.sent).includes('zzz')); assert.ok(!JSON.stringify(b.local).includes('zzz'));
  assert.equal(b.pages()[0].pages[0].title, 'example.com');
});

await test('lost connection: the list waits and goes out on the next connect, once', async () => {
  const b = await start({ tabs: tabs() });
  await b.send(focus()); await b.view(2);
  await b.drop(); assert.deepEqual(b.sent, []); assert.equal(b.local.taskPages.live.sessionID, 's1');
  await b.reconnect(); await b.send(END); assert.equal(b.pages().length, 1);
  skew += 5000; await b.drop(); await b.reconnect(); await b.send(END); assert.equal(b.pages().length, 1, 'already sent');
});

await test('a connection lost right after sending: sent again', async () => {
  const b = await start({ tabs: tabs() });
  await b.send(focus()); await b.view(2); await b.send(END);
  await b.drop(); await b.reconnect(); await b.send(END);
  assert.equal(b.pages().length, 2); assert.deepEqual(b.pages()[0], b.pages()[1]);
});

await test('Firefox closed mid-focus: sent after a restart, dropped after 24 hours', async () => {
  const b = await start({ tabs: tabs() });
  await b.send(focus()); await b.view(2); await b.view(1); await b.drop();
  const local = clone(b.local);
  const again = await start({ tabs: tabs(), local, started: 'browser' }); await again.send(END);
  assert.equal(again.pages()[0].sessionID, 's1');
  const other = await start({ tabs: tabs(), local, started: 'browser' }); await other.send(focus({ sessionID: 's2', task: 't2' }));
  assert.equal(other.pages()[0].sessionID, 's1', 'also when the next focus is already running');
  skew += 25 * HOUR;
  const late = await start({ tabs: tabs(), local, started: 'browser' }); await late.send(END);
  assert.deepEqual(late.sent, []); assert.equal(late.local.taskPages, undefined);
});

await test('no answer in 24 hours: the hourly tidy-up drops the list', async () => {
  const b = await start({ tabs: tabs() });
  await b.send(focus()); await b.view(2); await b.send(END); assert.equal(b.local.taskPages.pending.length, 1);
  skew += 24 * HOUR; b.ev.alarm.fire({ name: 'task-pages' }); await b.settle();
  assert.equal(b.local.taskPages, undefined);
});

await test('opening: once per focus, in the background, not what is open, unknown or hidden', async () => {
  const b = await start({ tabs: [tab(1, YES, { active: true }), tab(2, `${DOC2}#x`)], ...keeping });
  const msg = focus({ open: ['p1', 'p2', 'p3', 'gone', 'p1'], block: ['no.test'] });
  await b.send(msg);
  assert.deepEqual(b.created.map((t) => [t.url, t.active, t.discarded, t.title]), [[DOC, false, true, 'Doc']]);
  assert.equal(b.tabs.find((t) => t.active).id, 1); assert.deepEqual(b.hidden(), []);
  await b.api.tabs.remove(b.created[0].id);
  await b.send(msg); await b.drop(); await b.reconnect(); await b.send(msg); await b.send(END); await b.send(msg);
  const restarted = await start({ tabs: tabs(), local: clone(b.local), started: 'browser' }); await restarted.send(msg);
  assert.equal(b.created.length, 1); assert.deepEqual(restarted.created, []);
  await b.send(focus({ sessionID: 's2', open: ['p1'] })); assert.equal(b.created.length, 2, 'a new focus opens them again');
});

await test('opening: not another task\'s pages, and nothing without a task', async () => {
  const b = await start({ tabs: tabs(), ...keeping });
  await b.send(focus({ task: 't2', open: ['p2'] })); await b.send(focus({ sessionID: 's3', task: null, open: ['p2'] }));
  assert.deepEqual(b.created, []);
});

await test('opening from the focus page: the first one is selected', async () => {
  const b = await start({ tabs: [tab(1, NO, { active: true })], ...keeping });
  await b.send(focus({ open: ['p1', 'p2'], block: ['no.test'] }));
  const opened = b.created.filter((t) => !t.url.startsWith(PAGE) && !t.url.startsWith('about:'));
  assert.deepEqual(opened.map((t) => t.url), [DOC, DOC2]);
  assert.equal(b.tabs.find((t) => t.active).url, DOC); assert.deepEqual(b.hidden(), [1]);
});

await test('opening waits for a window, and for tabs that are just loading', async () => {
  const b = await start({ windows: [], tabs: [], ...keeping });
  await b.send(focus({ open: ['p1'] })); assert.deepEqual(b.created, []);
  b.windows.push({ id: 1, focused: true }); b.restoreTab(tab(9, 'about:blank', { active: true, status: 'loading' })); b.ev.win.fire({ id: 1 });
  await b.settle(); assert.deepEqual(b.created, []);
  b.set(b.tabs[0].id, { url: DOC, status: 'complete' }); await new Promise((r) => setTimeout(r, 350)); await b.settle();
  assert.deepEqual(b.created, [], 'it turned out to be open already');
  assert.equal(b.local.taskPages.opened.length, 1);
});

await test('answers and forgetTask never touch the focus or a tab', async () => {
  const b = await start({ tabs: [...tabs(), tab(6, NO)], ...keeping });
  await b.send(focus({ block: ['no.test'] })); assert.deepEqual(b.hidden(), [6]);
  const before = clone([b.tabs, b.session, b.local.focusTabs]);
  for (const m of [{ v: 1, type: 'remember', sessionID: 's0', task: 't1', keep: [], forget: ['p1'] }, { v: 1, type: 'remember', keep: 3 }, { v: 1, type: 'forgetTask', task: 't1' }]) await b.send(m);
  assert.deepEqual([b.tabs, b.session, b.local.focusTabs], before); assert.deepEqual(b.local.taskPages?.tasks ?? [], []);
});

await test('switching it off drops what was noted, keeps what was chosen; deleting by hand', async () => {
  const b = await start({ tabs: tabs(), ...keeping });
  await b.send(focus()); await b.view(2); await b.view(3);
  await b.api.storage.local.set({ settings: { followFocus: true, rememberPages: false } }); await b.settle();
  assert.equal(b.local.taskPages.live, null); assert.equal(b.local.taskPages.tasks[0].pages.length, 3);
  await b.send(END); assert.deepEqual(b.sent, []);
  await b.follower.removeTaskPages({ task: 't1', id: 'p1' }); assert.deepEqual(b.local.taskPages.tasks[0].pages.map((p) => p.id), ['p2', 'p3']);
  await b.follower.removeTaskPages({}); assert.equal(b.local.taskPages, undefined);
});
await test('without data consent nothing is noted, sent or opened; hiding tabs still works', async () => {
  for (const data of [null, [], ['browsingActivity'], ['websiteContent']]) {
    const b = await start({ tabs: [...tabs(), tab(6, NO)], data, ...keeping });
    await b.send(focus({ block: ['no.test'], open: ['p1'] })); assert.deepEqual(b.hidden(), [6]);
    await b.view(2); await b.send(END);
    assert.deepEqual(b.sent, []); assert.deepEqual(b.created, []); assert.deepEqual(b.hidden(), []);
    assert.equal(b.local.taskPages.live, null); assert.deepEqual(b.local.taskPages.pending, []);
  }
});

await test('consent withdrawn mid-focus: setting off, noted pages gone, tabs stay hidden, granting again changes nothing', async () => {
  for (const left of [[], ['browsingActivity'], ['websiteContent']]) {
    const b = await start({ tabs: [...tabs(), tab(6, NO)], ...keeping });
    await b.send(focus({ block: ['no.test'] })); await b.view(2); await b.view(3);
    b.data = left; b.ev.revoked.fire({ permissions: [], data_collection: ['websiteContent'] }); await b.settle();
    assert.equal(b.local.settings.rememberPages, false); assert.equal(b.local.settings.followFocus, true);
    assert.equal(b.local.taskPages.live, null); assert.equal(b.local.taskPages.tasks[0].pages.length, 3);
    assert.deepEqual(b.hidden(), [6]); assert.equal(b.port().open, true);
    b.data = ['browsingActivity', 'websiteContent']; b.ev.added.fire({ data_collection: b.data }); await b.settle();
    await b.view(2); await b.send(END); assert.deepEqual(b.sent, []); assert.equal(b.local.settings.rememberPages, false);
  }
});
process.exit(0);
