// Optional local menu-bar metadata. Inference never depends on this listener.
export function beginModelActivity(client, model, ollamaUrl) {
  let url;
  try { url = new URL(ollamaUrl); } catch { return () => {}; }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.port !== '11434') return () => {};
  const request = crypto.randomUUID();
  let sequence = 0;
  let pending = Promise.resolve();
  const report = (event) => {
    const body = JSON.stringify({ client, model, request, event, sequence: sequence++ });
    // Keep starts, heartbeats and finishes ordered, even for very short calls.
    pending = pending.then(() => fetch('http://127.0.0.1:8768/activity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      signal: AbortSignal.timeout(1000),
    })).catch(() => {});
  };
  report('active');
  const timer = setInterval(() => report('active'), 10000);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    report('finished');
  };
}
