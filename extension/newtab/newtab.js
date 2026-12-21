// Research Trail — new tab page: the ambush point for research tangents.
// Every tangent starts with a new tab, so this is where you get one gentle
// prompt to scope it into a workspace before you wander off and forget.

import * as db from '../lib/db.js';
import { workspaceSort } from '../lib/util.js';
import { isArchived } from '../lib/workspaces.js';
import { openSidePanel } from '../lib/sidepanel.js';
import { FOCUS_STATE_KEY } from '../lib/focus-setting.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

function tick() {
  $('clock').textContent = new Date().toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}
tick();
setInterval(tick, 15000);

// Firefox opens its sidebar only from a click, before any await, so the
// handlers below start opening it first and let it finish in the background.
function openPanel() {
  return openSidePanel().catch((e) => console.warn('[Research Trail] open panel', e));
}

async function start() {
  const name = $('ws-name').value.trim();
  if (!name) {
    $('ws-name').focus();
    return;
  }
  const panel = openPanel();
  await send({ type: 'create-workspace', name });
  const started = $('started');
  started.hidden = false;
  started.textContent = `“${name}” is live — everything you browse now lands on its map.`;
  $('ws-name').value = '';
  await panel;
  render();
}

async function render() {
  const state = await send({ type: 'get-state' });
  const journey = state.journey;

  $('current-name').textContent = journey ? journey.name : '…';
  const c = state.counts || { nodes: 0, edges: 0 };
  $('current-meta').textContent =
    `${c.nodes} page${c.nodes === 1 ? '' : 's'} · ${c.edges} connection${c.edges === 1 ? '' : 's'}`;
  if (journey) $('map-link').href = `../journey/journey.html?j=${journey.id}`;

  const pausedNote = $('paused-note');
  pausedNote.hidden = !state.paused;
  $('resume-btn').onclick = async () => {
    await send({ type: 'set-paused', paused: false });
    render();
  };

  // Recent workspaces as one-click switch chips.
  const list = $('ws-list');
  list.textContent = '';
  const journeys = (await db.getAll('journeys'))
    .sort(workspaceSort)
    .filter((j) => !isArchived(j) && j.id !== journey?.id)
    .slice(0, 6);
  if (journeys.length) {
    const label = document.createElement('div');
    label.className = 'ws-label';
    label.textContent = 'Switch workspace';
    list.appendChild(label);
    for (const j of journeys) {
      const chip = document.createElement('button');
      chip.textContent = j.name;
      chip.onclick = async () => {
        const panel = openPanel();
        const result = await send({ type: 'switch-workspace', journeyId: j.id });
        if (result?.error) {
          $('started').hidden = false;
          $('started').textContent = result.error;
          render();
          return;
        }
        await panel;
        render();
      };
      list.appendChild(chip);
    }
  }
}

// A running MyWorkspaces focus (Firefox, when the setting is on).
function renderFocus(focus) {
  $('focus').hidden = !focus?.active;
  document.title = (focus?.active && focus.intention) || 'New Tab';
  if (!focus?.active) return;
  $('focus-intention').textContent = focus.intention || 'Your MyWorkspaces focus';
  $('focus-until').textContent = focus.endsAt > Date.now()
    ? ` until ${new Date(focus.endsAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : '';
}
chrome.storage.session.get(FOCUS_STATE_KEY).then((s) => renderFocus(s[FOCUS_STATE_KEY]));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes[FOCUS_STATE_KEY]) renderFocus(changes[FOCUS_STATE_KEY].newValue);
});

$('start-btn').onclick = start;
$('ws-name').onkeydown = (e) => {
  if (e.key === 'Enter') start();
};
$('panel-btn').onclick = openPanel;

render();
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'trail-updated') render();
});
