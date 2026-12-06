// Manual AI mode (settings.aiPaused): checks the real enqueueJob/processQueue
// from background.js against stub storage and a stub Ollama.
// Run: node tests/manual-ai-queue.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
const src = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const a = src.indexOf('async function enqueueJob'), b = src.indexOf('async function runEmbedBatch');
const code = src.slice(a, b > a ? b : src.indexOf('\n// ', src.indexOf('async function processQueue') + 10));
let jobs = [], ran = [], session = {}, settings = { aiPaused: true }, n = 0;
const db = {
  getByIndex: async (_s, _i, st) => jobs.filter(j => j.status === st),
  put: async (_s, j) => { jobs = jobs.filter(x => x.id !== j.id).concat([j]); },
  remove: async (_s, id) => { jobs = jobs.filter(x => x.id !== id); },
  removeKeys: async (_s, ids) => { jobs = jobs.filter(x => !ids.includes(x.id)); },
  get: async () => ({ id: 'j', name: 'W' }), getAll: async () => jobs,
};
const chrome = {
  storage: { session: { get: async k => ({ [k]: session[k] }), set: async o => Object.assign(session, o), remove: async k => { delete session[k]; } } },
  idle: { queryState: (_t, cb) => cb('idle') }, alarms: { onAlarm: { addListener() {} } },
};
const f = new Function('db', 'chrome', 'getSettings', 'uid', 'runJob', 'runEmbedBatch', 'notifyTrailUpdated', 'isScratch', 'ollama', 'MAX_JOB_ATTEMPTS', 'setTimeout',
  code + '\nreturn { enqueueJob, processQueue, setManualRun, manualRunActive };');
const q = f(db, chrome, async () => settings, () => 'id' + (++n),
  async j => ran.push(j.type), async batch => ran.push('embed x' + batch.length), () => {}, () => false,
  { isOfflineError: () => false, isEmbedUnsupportedError: () => false, isTimeoutError: () => false }, 4, (fn) => fn());

// Manual mode: background jobs wait.
await q.enqueueJob('j', 'summarize', 'n1');
await q.enqueueJob('j', 'embed', 'n1');
await q.processQueue();
assert.deepEqual(ran, []); console.log('ok: background jobs wait in manual mode');
// A button press runs just that job.
await q.enqueueJob('j', 'synthesize', null, {}, { manual: true });
await q.processQueue();
assert.deepEqual(ran, ['synthesize']); assert.equal(jobs.length, 2); console.log('ok: asked-for job runs alone');
// A pressed duplicate of a waiting job gets promoted.
await q.enqueueJob('j', 'summarize', 'n1', {}, { manual: true });
await q.processQueue();
assert.deepEqual(ran, ['synthesize', 'summarize']); console.log('ok: pressing for a waiting job runs it');
// Run AI drains everything, including follow-ups, then the run ends.
ran = [];
await q.setManualRun(true);
await q.processQueue();
assert.deepEqual(ran, ['embed x1', 'tangent-scan']); assert.equal(jobs.length, 0);
assert.equal(await q.manualRunActive(), false); console.log('ok: Run AI drains queue and follow-ups, then stops');
// After the run, new work waits again.
ran = []; await q.enqueueJob('j', 'summarize', 'n2'); await q.processQueue();
assert.deepEqual(ran, []); console.log('ok: new work waits after the run');
// Automatic mode runs everything.
settings = { aiPaused: false }; await q.processQueue();
assert.deepEqual(ran, ['summarize']); console.log('ok: automatic mode unchanged');
