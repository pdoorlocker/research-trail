// Research Trail — journey page: graph, timeline, drawer, settings, exports.

import * as db from '../lib/db.js';
import { isArchived, isScratchWorkspace } from '../lib/workspaces.js';
import {
  baseDomain, formatDuration, faviconUrl, getSettings, saveSettings, truncate,
  makeConnectorClassifier, thinPage, isEmbeddable, isFillerPage, hostOf,
} from '../lib/util.js';
import { FOCUS_PERMISSIONS, TASK_PAGES_DATA, TASK_PAGES_KEY, canFollowFocus, maySendPages } from '../lib/focus-setting.js';
import { prune, readStore } from '../lib/task-pages.js';
import { ASK_SYSTEM_PROMPT, buildIndexBlock, buildDetailBlock } from '../lib/ask.js';
import { chatStream } from '../lib/ollama.js';
import { exportAll, importAll, describeBackup, validate } from '../lib/backup.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

let journey = null;
let nodes = [];
let edges = [];

// Temporary domain scope, mirroring the side panel's lens: while non-empty,
// the graph and timeline show only these domains' pages. Ephemeral by
// design — cleared on workspace switch, never persisted.
const domainScope = new Set();

// Same key node ring colors hash on (host sans www), so the chip strip's
// colors match the rings exactly.
function domainKeyOf(n) {
  return n.host.replace(/^www\./, '');
}

function visibleNodes() {
  return domainScope.size ? nodes.filter((n) => domainScope.has(domainKeyOf(n))) : nodes;
}
let cy = null;
let selectedNodeId = null;
let connectFromId = null;
let graphSignature = '';
let journeyJobs = {}; // pending AI work for this journey: { synthesize, connections }
let tabMap = { byNode: {}, activeNodeId: null }; // which nodes have live tabs
const hooksRequested = new Set(); // workspaces we've asked to backfill handles for
const topicsRequested = new Set(); // scratch workspaces we've asked to organize
let allNodes = []; // unfiltered; `nodes` is the topic-filtered view in Scratch
let topics = [];
let selectedTopicId = null; // which Scratch topic's map is open (null = topic list)
// "Not yet organized" is mostly filler (searches, logins, text-less app
// screens) the organizer can't place by design; its map hides that unless
// asked, so the pages that COULD still cluster aren't buried.
let showUnsortedFiller = false;
let unsortedFillerCount = 0;
let activeSuggestion = null; // split suggestion being previewed
let previewActive = false;
let scratchLiteActive = false; // viewing Scratch while lite processing is on
let embedDisabledActive = false; // installed model can't embed — no vectors are coming

function isScratchJourney(j) {
  return j?.kind === 'scratch' || j?.name === 'Scratch';
}

// ---------- Bootstrap ----------

async function init() {
  const launchParams = new URLSearchParams(location.search);
  $('evidence-board-btn').onclick = () => {
    if(journey) location.href = '../evidence/index.html?' + new URLSearchParams({j:journey.id});
  };
  $('evidence-walk-btn').onclick = () => {
    if(journey) location.href = '../evidence/index.html?' + new URLSearchParams({j:journey.id,walk:'1'});
  };
  wireTopbar();
  wireArchive();
  wireDrawer();
  wireSettings();
  wirePreview();
  wireSearch();
  wireAsk();
  $('filler-toggle').onclick = () => {
    showUnsortedFiller = !showUnsortedFiller;
    graphSignature = '';
    cy?.elements().remove();
    loadData(journey.id);
  };
  $('topics-back').onclick = () => {
    selectedTopicId = null;
    graphSignature = '';
    cy?.elements().remove();
    loadData(journey.id);
  };

  const journeys = (await db.getAll('journeys')).sort((a, b) => b.createdAt - a.createdAt);
  const requested = launchParams.get('j');
  const current = journeys.find((j) => j.id === requested)
    || journeys.find((j) => !isArchived(j)) || journeys[0] || null;
  const select = $('journey-select');
  await refreshJourneyPicker(current?.id);
  select.onchange = () => switchJourney(select.value);

  if (current) {
    select.value = current.id;
    await switchJourney(current.id);
  } else {
    $('empty-state').hidden = false;
    renderAsk();
  }
  if (launchParams.get('archived')) await openArchived();
  // Deep link from the side panel's Ask button: land straight in the conversation.
  if (launchParams.get('ask')) activateTab('ask');

  // Arriving via a suggestion notification (?suggest=<id>): jump straight
  // into the split preview, switching workspaces first if needed.
  const suggestId = launchParams.get('suggest');
  if (suggestId) {
    const res = await send({ type: 'list-suggestions' });
    const s = (res.suggestions || []).find((x) => x.id === suggestId);
    if (s) {
      if (s.journeyId !== journey?.id) {
        select.value = s.journeyId;
        await switchJourney(s.journeyId);
      }
      enterPreview(s);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'trail-updated') {
      searchIndex = null;
      refreshJourneyPicker(journey?.id);
      if ($('archived-modal').open) renderArchivedList();
      if (msg.journeyId === journey?.id) scheduleReload();
    }
    if (msg.type === 'tabs-updated' && journey) scheduleReload();
  });
  pollJobStatus();
  setInterval(pollJobStatus, 6000);
}

async function switchJourney(id) {
  history.replaceState(null, '', `?j=${id}`);
  await refreshJourneyPicker(id);
  selectedNodeId = null;
  connectFromId = null;
  selectedTopicId = null;
  domainScope.clear();
  previewActive = false;
  activeSuggestion = null;
  $('preview-banner').hidden = true;
  graphSignature = '';
  cy?.elements().remove();
  closeDrawer();
  await loadData(id);
  loadAskThread(id); // each workspace keeps its own conversation
}

let reloadTimer = null;
function scheduleReload() {
  // Generous debounce: while the AI queue is draining, jobs finish every few
  // seconds and each reload re-reads the whole workspace — don't storm it.
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => loadData(journey.id), 1500);
}

async function loadData(id) {
  journey = await db.get('journeys', id);
  if (!journey) return;
  allNodes = (await db.getByIndex('nodes', 'byJourney', id)).sort((a, b) => a.createdAt - b.createdAt);
  edges = await db.getByIndex('edges', 'byJourney', id);
  const scratch = isScratchJourney(journey);
  scratchLiteActive = scratch && (await getSettings()).scratchLite !== false;
  // The "Not yet organized" breakdown must not claim pages are "waiting for
  // AI" when the installed model can't embed at all — nothing is coming.
  embedDisabledActive = !!(await chrome.storage.local.get('embedDisabled')).embedDisabled;
  topics = scratch ? await db.getByIndex('topics', 'byJourney', id) : [];
  if (selectedTopicId && !topics.some((t) => t.id === selectedTopicId) && selectedTopicId !== '__unsorted') {
    selectedTopicId = null; // topic got merged away or deleted
  }
  nodes = scratch && selectedTopicId
    ? allNodes.filter((n) => (selectedTopicId === '__unsorted'
        ? !n.topicId || !topics.some((t) => t.id === n.topicId)
        : n.topicId === selectedTopicId))
    : allNodes;
  unsortedFillerCount = 0;
  if (scratch && selectedTopicId === '__unsorted') {
    const isConn = makeConnectorClassifier(edges);
    const filler = new Set(nodes.filter((n) => isFillerPage(n, isConn)).map((n) => n.id));
    unsortedFillerCount = filler.size;
    if (!showUnsortedFiller) nodes = nodes.filter((n) => !filler.has(n.id));
  }
  const fillerBtn = $('filler-toggle');
  fillerBtn.hidden = !unsortedFillerCount;
  fillerBtn.textContent = showUnsortedFiller ? 'Hide filler' : `Show ${unsortedFillerCount} filler pages`;
  fillerBtn.title = 'Searches, logins, carts and app screens with no readable text: pages the organizer never groups on their own';

  const state = await send({ type: 'get-state' });
  tabMap = state.activeJourneyId === id
    ? await send({ type: 'tab-map' })
    : { byNode: {}, activeNodeId: null };
  const chip = $('status-chip');
  if (isArchived(journey)) {
    chip.textContent = 'archived';
    chip.className = 'chip';
  } else if (state.activeJourneyId === id) {
    chip.textContent = state.paused ? 'paused' : '● recording';
    chip.className = state.paused ? 'chip' : 'chip recording';
  } else {
    chip.textContent = journey.status === 'done' ? 'finished' : 'idle';
    chip.className = 'chip';
  }

  renderArchiveState();

  // Pages summarized before handles existed: ask for a backfill once.
  // Not for Scratch — the condition matches excerpt-only pages, and lite
  // mode deliberately avoids spending the chat model on ambient browsing.
  if (!scratch && !isArchived(journey) && !hooksRequested.has(id)
      && allNodes.filter((n) => (n.summary?.length || n.excerpt) && !n.hook).length >= 2) {
    hooksRequested.add(id);
    send({ type: 'refresh-hooks', journeyId: id });
  }
  // Scratch with unorganized pages OR topics stuck without names (e.g. the
  // naming call failed while Ollama was unreachable): kick the organizer
  // once per session.
  if (scratch && !topicsRequested.has(id)
      && (allNodes.filter((n) => !n.topicId).length >= 3
        || topics.some((t) => !t.name))) {
    topicsRequested.add(id);
    send({ type: 'refresh-topics', journeyId: id });
  }

  // Split suggestions live on named workspaces only.
  if (!scratch && !isArchived(journey) && !previewActive) {
    const res = await send({ type: 'list-suggestions', journeyId: id });
    renderSuggestStrip(res.suggestions?.[0] || null);
  } else {
    renderSuggestStrip(null);
  }

  // Scratch's graph tab opens as the topic list; a selected topic shows its map.
  const showTopics = scratch && !selectedTopicId;
  $('topics-view').hidden = !showTopics || !allNodes.length;
  $('topics-back').hidden = !(scratch && selectedTopicId);
  const topicChip = $('topic-name');
  if (scratch && selectedTopicId) {
    topicChip.hidden = false;
    topicChip.textContent = selectedTopicId === '__unsorted'
      ? 'Not yet organized'
      : (topics.find((t) => t.id === selectedTopicId)?.name || 'Organizing…');
  } else {
    topicChip.hidden = true;
  }

  renderSynthesis();
  if (showTopics) {
    $('domain-strip').hidden = true;
    renderTopicsView();
  } else {
    renderDomainStrip();
    renderGraph();
  }
  // The timeline measures DOM positions, so it only renders while visible;
  // switching to the tab re-renders it (and skipping it here saves a full
  // DOM rebuild on every background update).
  if (!$('timeline-view').hidden) renderTimeline();
  $('empty-state').hidden = nodes.length > 0 || showTopics;
  renderAskContext();
  renderStarred();
  if (selectedNodeId) renderDrawer();
  if (openEdgeId && $('edge-modal').open && !populateEdgeModal(openEdgeId)) {
    $('edge-modal').close(); // edge got deleted under us
  }
}

// ---------- Archive and return ----------
// Looking at a workspace never changes where capture goes. Resuming is an
// explicit background action; archives remain available to global search.

async function refreshJourneyPicker(currentId) {
  const journeys = (await db.getAll('journeys')).sort((a, b) => b.createdAt - a.createdAt);
  const select = $('journey-select');
  select.textContent = '';
  const add = (j, parent = select) => {
    const option = document.createElement('option');
    option.value = j.id;
    option.textContent = j.name;
    parent.appendChild(option);
  };
  for (const j of journeys.filter((j) => !isArchived(j))) add(j);
  const inspected = journeys.find((j) => j.id === currentId && isArchived(j));
  if (inspected) {
    const group = document.createElement('optgroup');
    group.label = 'Archived · viewing only';
    add(inspected, group);
    select.appendChild(group);
  }
  select.disabled = !select.options.length;
  if (select.disabled) {
    const option = document.createElement('option');
    option.textContent = 'No workspaces yet';
    select.appendChild(option);
  }
  if (currentId) select.value = currentId;
}

function renderArchiveState() {
  const archived = isArchived(journey);
  $('archive-btn').hidden = !journey || archived || isScratchWorkspace(journey);
  $('archive-banner').hidden = !archived;
  if (archived) {
    $('archive-date').textContent = `Archived ${new Date(journey.archivedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}`;
    $('archive-note').textContent = journey.closingNote || 'No closing note was added.';
    $('archive-note-date').hidden = !journey.closingNote || !journey.closingNoteAt;
    $('archive-note-date').textContent = journey.closingNote && journey.closingNoteAt
      ? `Closing note recorded ${new Date(journey.closingNoteAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}`
      : '';
  }
}

let archivedListRender = 0;
async function renderArchivedList() {
  const render = ++archivedListRender;
  const query = $('archived-search').value.trim().toLocaleLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const archived = (await db.getAll('journeys')).filter(isArchived)
    .sort((a, b) => b.archivedAt - a.archivedAt);
  if (render !== archivedListRender) return;
  const matches = archived.filter((j) => terms.every((term) => `${j.name} ${j.closingNote || ''}`.toLocaleLowerCase().includes(term)));
  const list = $('archived-list');
  list.textContent = '';
  if (!matches.length) {
    const empty = document.createElement('p');
    empty.className = 'archive-empty muted';
    empty.textContent = archived.length ? 'No archived research matches.' : 'Nothing archived yet. Archive a workspace when you’re ready to put it away.';
    list.appendChild(empty);
  }
  for (const j of matches) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'archived-item';
    const title = document.createElement('strong');
    title.textContent = j.name;
    const date = document.createElement('span');
    date.className = 'muted small';
    date.textContent = `Archived ${new Date(j.archivedAt).toLocaleDateString()}`;
    const note = document.createElement('p');
    note.textContent = j.closingNote || 'No closing note';
    const open = document.createElement('span');
    open.className = 'archived-open';
    open.textContent = 'Read investigation →';
    item.append(title, date, note);
    if (j.closingNote && j.closingNoteAt) {
      const noteDate = document.createElement('span');
      noteDate.className = 'muted small';
      noteDate.textContent = `Closing note recorded ${new Date(j.closingNoteAt).toLocaleDateString()}`;
      item.appendChild(noteDate);
    }
    item.appendChild(open);
    item.onclick = async () => {
      $('archived-modal').close();
      await switchJourney(j.id);
    };
    list.appendChild(item);
  }
}

async function openArchived() {
  $('archived-search').value = '';
  await renderArchivedList();
  if (!$('archived-modal').open) $('archived-modal').showModal();
  $('archived-search').focus();
}

function wireArchive() {
  $('archived-btn').onclick = openArchived;
  $('archived-close').onclick = () => $('archived-modal').close();
  $('archived-search').oninput = renderArchivedList;
  $('archive-btn').onclick = () => {
    if (!journey || isArchived(journey) || isScratchWorkspace(journey)) return;
    $('archive-title').textContent = `Archive “${journey.name}”`;
    $('closing-note').value = journey.closingNote || '';
    $('archive-error').hidden = true;
    $('archive-modal').showModal();
    $('closing-note').focus();
  };
  $('archive-cancel').onclick = () => $('archive-modal').close();
  $('archive-form').onsubmit = async (event) => {
    event.preventDefault();
    const button = $('archive-confirm');
    button.disabled = true;
    try {
      const result = await send({ type: 'archive-workspace', journeyId: journey.id, closingNote: $('closing-note').value.trim() });
      if (result?.error || !result?.ok) throw new Error(result?.error || 'Could not archive this workspace.');
      $('archive-modal').close();
      await refreshJourneyPicker(journey.id);
      await loadData(journey.id);
      toast('Workspace archived. Your research is kept here.');
    } catch (error) {
      $('archive-error').textContent = error.message;
      $('archive-error').hidden = false;
    } finally {
      button.disabled = false;
    }
  };
  $('resume-research-btn').onclick = async () => {
    const button = $('resume-research-btn');
    button.disabled = true;
    try {
      const result = await send({ type: 'resume-workspace', journeyId: journey.id });
      if (result?.error || !result?.ok) throw new Error(result?.error || 'Could not resume this workspace.');
      await refreshJourneyPicker(journey.id);
      await loadData(journey.id);
      toast(`Recording into ${journey.name}.`);
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  };
}

// ---------- Search ----------
// One box, every workspace: matches hooks, titles, summaries, notes, tags,
// hosts and URLs. Picking a result jumps there — switching workspace (and
// Scratch topic) if needed — then selects, centers, and opens the drawer.

let searchIndex = null;
let searchIndexAt = 0;
let searchTimer = null;

async function buildSearchIndex() {
  if (searchIndex && Date.now() - searchIndexAt < 30000) return searchIndex;
  const [allN, allJ] = await Promise.all([db.getAll('nodes'), db.getAll('journeys')]);
  const wsName = new Map(allJ.map((j) => [j.id, (isArchived(j) ? 'Archived · ' : '') + j.name]));
  searchIndex = allN.map((n) => ({
    id: n.id,
    journeyId: n.journeyId,
    topicId: n.topicId || null,
    title: n.title || '',
    hook: n.hook || '',
    host: n.host,
    url: n.url,
    notes: n.notes || '',
    tags: (n.tags || []).join(' '),
    summary: (n.summary || []).join(' '),
    ws: wsName.get(n.journeyId) || '',
  }));
  searchIndexAt = Date.now();
  return searchIndex;
}

function searchScore(entry, terms) {
  let score = 0;
  const fields = [
    [entry.hook, 4], [entry.title, 3], [entry.tags, 2], [entry.notes, 2],
    [entry.summary, 1], [entry.host, 1], [entry.url, 0.5], [entry.ws, 1],
  ];
  for (const term of terms) {
    let termScore = 0;
    for (const [text, weight] of fields) {
      if (text && text.toLowerCase().includes(term)) termScore = Math.max(termScore, weight);
    }
    if (!termScore) return 0; // every term must match somewhere
    score += termScore;
  }
  return score;
}

async function runSearch(q) {
  const box = $('search-results');
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) {
    box.hidden = true;
    return;
  }
  const index = await buildSearchIndex();
  const hits = index
    .map((e) => ({ e, score: searchScore(e, terms) }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  box.textContent = '';
  if (!hits.length) {
    const empty = document.createElement('div');
    empty.className = 'search-empty';
    empty.textContent = 'No pages match.';
    box.appendChild(empty);
  }
  hits.forEach(({ e }, i) => {
    const item = document.createElement('div');
    item.className = 'search-item' + (i === 0 ? ' hot' : '');
    const img = document.createElement('img');
    img.src = faviconUrl(e.url, 16);
    img.alt = '';
    const main = document.createElement('div');
    main.className = 's-main';
    const title = document.createElement('div');
    title.className = 's-title';
    title.textContent = e.hook || e.title || e.host;
    const sub = document.createElement('div');
    sub.className = 's-sub';
    sub.textContent = e.hook && e.title ? `${e.title} · ${e.host}` : e.host;
    main.append(title, sub);
    const ws = document.createElement('span');
    ws.className = 's-ws';
    ws.textContent = e.ws;
    item.append(img, main, ws);
    item.onclick = () => openSearchResult(e);
    box.appendChild(item);
  });
  box.hidden = false;
}

async function openSearchResult(entry) {
  $('search-results').hidden = true;
  $('search').value = '';
  searchIndex = null; // next search re-reads fresh data
  if (entry.journeyId !== journey?.id) {
    await switchJourney(entry.journeyId);
  }
  if (isScratchJourney(journey)) {
    const target = entry.topicId || '__unsorted';
    // A search hit on a filler page must actually land on the map.
    if (target === '__unsorted' && !showUnsortedFiller) {
      const isConn = makeConnectorClassifier(await db.getByIndex('edges', 'byJourney', journey.id));
      const n = await db.get('nodes', entry.id);
      if (n && isFillerPage(n, isConn)) {
        showUnsortedFiller = true;
        selectedTopicId = null; // force the reload below
      }
    }
    if (selectedTopicId !== target) {
      selectedTopicId = target;
      graphSignature = '';
      cy?.elements().remove();
      await loadData(journey.id);
    }
  }
  selectedNodeId = entry.id;
  renderDrawer();
  if (cy) {
    cy.elements(':selected').unselect();
    const el = cy.getElementById(entry.id);
    if (el.length) {
      el.select();
      cy.animate({ center: { eles: el }, duration: 250, easing: 'ease-out' });
    }
  }
}

function wireSearch() {
  const input = $('search');
  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(input.value.trim()), 200);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = $('search-results').querySelector('.search-item');
      first?.click();
    } else if (e.key === 'Escape') {
      $('search-results').hidden = true;
      input.blur();
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#search-wrap')) $('search-results').hidden = true;
  });
  // "/" from anywhere focuses search, like every good tool.
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/') return;
    const t = document.activeElement;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault();
    input.focus();
  });
}

// ---------- Scratch topics view ----------

function renderTopicsView() {
  const list = $('topics-list');
  list.textContent = '';
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const groups = new Map(); // topicId | '__unsorted' -> nodes
  for (const n of allNodes) {
    const key = n.topicId && topicById.has(n.topicId) ? n.topicId : '__unsorted';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  }
  const lastVisit = (ns) => Math.max(...ns.map((n) => n.visits[n.visits.length - 1]?.at ?? n.createdAt));
  const entries = [...groups.entries()].sort((a, b) => lastVisit(b[1]) - lastVisit(a[1]));

  for (const [key, members] of entries) {
    const topic = topicById.get(key);
    const card = document.createElement('div');
    card.className = 'topic-card';
    card.onclick = () => {
      selectedTopicId = key;
      graphSignature = '';
      cy?.elements().remove();
      loadData(journey.id);
    };

    const main = document.createElement('div');
    main.className = 'topic-main';
    const name = document.createElement('div');
    if (key === '__unsorted') {
      name.className = 'topic-name pending';
      name.textContent = 'Not yet organized';
    } else if (!topic.name) {
      name.className = 'topic-name pending';
      name.textContent = 'Organizing…';
    } else {
      name.className = 'topic-name';
      name.textContent = topic.name;
    }
    const meta = document.createElement('div');
    meta.className = 'topic-meta';
    const times = members.map((n) => n.visits[0]?.at ?? n.createdAt);
    const fmt = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const from = fmt(Math.min(...times));
    const to = fmt(lastVisit(members));
    meta.textContent = `${members.length} page${members.length === 1 ? '' : 's'} · ${from === to ? from : `${from} – ${to}`}`;
    main.append(name, meta);
    if (key === '__unsorted') {
      // Honest accounting instead of two arbitrary page hooks: say WHY each
      // page is unorganized, using the organizer's own classification (shared
      // via lib/util.js so this can't drift from what clustering does).
      // Sorted biggest-cause-first so it survives the ellipsis; full list on
      // hover.
      const isConn = makeConnectorClassifier(edges);
      const counts = { noText: 0, utility: 0, waiting: 0, loose: 0 };
      for (const n of members) {
        if (thinPage(n) || !isEmbeddable(n)) counts.noText++;
        else if (isConn(n)) counts.utility++;
        else if (!n.embedding) counts.waiting++;
        else counts.loose++;
      }
      const labels = {
        noText: 'app screens with no readable text (heal on revisit)',
        utility: 'utility pages — searches, carts, logins',
        waiting: embedDisabledActive
          ? 'unprocessed — install an embedding model'
          : 'waiting for AI',
        loose: 'loose ends — no related pages yet',
      };
      const parts = Object.entries(counts)
        .filter(([, c]) => c > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([k, c]) => `${c} ${labels[k]}`);
      if (parts.length) {
        const why = document.createElement('div');
        why.className = 'topic-hooks';
        why.textContent = parts.join('  ·  ');
        why.title = parts.join('\n');
        main.appendChild(why);
      }
    } else {
      const sampleHooks = members.map((n) => n.hook).filter(Boolean).slice(0, 2);
      if (sampleHooks.length) {
        const hooks = document.createElement('div');
        hooks.className = 'topic-hooks';
        hooks.textContent = sampleHooks.join('  ·  ');
        main.appendChild(hooks);
      }
    }

    const favs = document.createElement('div');
    favs.className = 'topic-favs';
    const seen = new Set();
    for (const n of members) {
      const h = n.host.replace(/^www\./, '');
      if (seen.has(h) || seen.size >= 6) continue;
      seen.add(h);
      const img = document.createElement('img');
      img.src = faviconUrl(n.url, 16, n.favIconUrl);
      img.alt = '';
      favs.appendChild(img);
    }

    card.append(main, favs);
    if (key !== '__unsorted' && topic?.name) {
      const promote = document.createElement('button');
      promote.textContent = 'Make workspace';
      promote.title = 'Move these pages into a real workspace of their own';
      promote.onclick = async (e) => {
        e.stopPropagation();
        const res = await send({ type: 'promote-topic', topicId: key });
        if (res.error) toast(`Couldn't promote: ${res.error}`);
        else {
          toast(`“${topic.name}” is now its own workspace.`);
          switchJourney(res.journeyId);
        }
      };
      card.appendChild(promote);
    }
    list.appendChild(card);
  }
}

// ---------- Split suggestions ----------

function renderSuggestStrip(suggestion) {
  const strip = $('suggest-strip');
  if (!suggestion) {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  $('suggest-text').textContent =
    `Looks like a separate thread: “${suggestion.name}” — ${suggestion.nodeIds.length} pages`;
  $('suggest-review').onclick = () => enterPreview(suggestion);
}

function enterPreview(suggestion) {
  activeSuggestion = suggestion;
  previewActive = true;
  renderSuggestStrip(null);
  $('preview-name').textContent = `“${suggestion.name}”`;
  $('preview-meta').textContent =
    `The highlighted ${suggestion.nodeIds.length} pages would move into a new workspace. Everything else stays.`;
  $('preview-banner').hidden = false;
  applyPreviewDim();
}

function applyPreviewDim() {
  if (!previewActive || !cy || !activeSuggestion) return;
  const members = cy.collection(
    activeSuggestion.nodeIds.map((id) => cy.getElementById(id)).filter((n) => n.length),
  );
  cy.batch(() => {
    cy.elements().addClass('dimmed');
    const focus = members.union(members.edgesWith(members)).union(members.ancestors());
    focus.removeClass('dimmed');
    focus.edges().addClass('spotlit');
  });
}

async function exitPreview() {
  previewActive = false;
  activeSuggestion = null;
  $('preview-banner').hidden = true;
  clearSpotlight();
  loadData(journey.id);
}

function wirePreview() {
  $('preview-split').onclick = async () => {
    const res = await send({ type: 'resolve-suggestion', id: activeSuggestion.id, accept: true });
    if (res.error) {
      toast(`Couldn't split: ${res.error}`);
      exitPreview();
      return;
    }
    const target = res.journeyId;
    await exitPreview();
    toast('Split off into its own workspace.');
    switchJourney(target);
  };
  $('preview-keep').onclick = async () => {
    await send({ type: 'resolve-suggestion', id: activeSuggestion.id, accept: false });
    exitPreview();
    toast('Kept together — this exact set won\'t be suggested again.');
  };
}

// ---------- Top bar ----------

function wireTopbar() {
  $('synthesize-btn').onclick = async () => {
    if (!journey) return;
    journeyJobs.synthesize = true;
    updateAiButtons();
    renderSynthesis();
    await send({ type: 'synthesize', journeyId: journey.id });
  };
  $('similarity-btn').onclick = async () => {
    if (!journey) return;
    const res = await send({ type: 'recompute-similarity', journeyId: journey.id });
    if (res.error) {
      toast(`Similarity failed: ${res.error}`);
    } else if (res.tooFew) {
      toast('Need at least two captured pages to find connections.');
    } else if (res.queuedLlm) {
      journeyJobs.connections = true;
      updateAiButtons();
      toast('The model is reading through the pages to propose connections — they\'ll appear on the map when it finishes.');
    } else if (res.queuedEmbeds) {
      toast(`Queued ${res.queuedEmbeds} embedding job${res.queuedEmbeds === 1 ? '' : 's'} — ${res.created} connection${res.created === 1 ? '' : 's'} so far, click again once they finish.`);
    } else {
      toast(`${res.created} new connection${res.created === 1 ? '' : 's'} found across ${res.comparable} pages.`);
    }
  };

  $('export-btn').onclick = (e) => {
    e.stopPropagation();
    $('export-menu').hidden = !$('export-menu').hidden;
  };
  document.addEventListener('click', () => { $('export-menu').hidden = true; });
  for (const btn of document.querySelectorAll('#export-menu button')) {
    btn.onclick = () => exportJourney(btn.dataset.export);
  }

  $('settings-btn').onclick = openSettings;
  // Collapsed, the summary is a slim vertical strip: click anywhere on it to
  // expand; expanded, click its header to collapse.
  $('synthesis-panel').addEventListener('click', (e) => {
    if (!journey) return;
    const collapsed = synthesisCollapsed();
    if (!collapsed && !e.target.closest('.panel-head')) return;
    localStorage.setItem(`rt-syncol-${journey.id}`, collapsed ? '0' : '1');
    renderSynthesis();
  });
  $('e-close').onclick = () => $('edge-modal').close();

  for (const tab of document.querySelectorAll('.tab[data-tab]')) {
    tab.onclick = () => activateTab(tab.dataset.tab);
  }

  $('connect-cancel').onclick = cancelConnectMode;

  // Legend chips filter connections by type.
  for (const chip of document.querySelectorAll('.legend-toggle')) {
    chip.classList.toggle('off', hiddenEdgeTypes.has(chip.dataset.type));
    chip.onclick = () => {
      const type = chip.dataset.type;
      if (hiddenEdgeTypes.has(type)) hiddenEdgeTypes.delete(type);
      else hiddenEdgeTypes.add(type);
      localStorage.setItem('rt-hidden-edges', JSON.stringify([...hiddenEdgeTypes]));
      chip.classList.toggle('off', hiddenEdgeTypes.has(type));
      applyEdgeFilter();
    };
  }

  const zoomStep = (factor) => {
    if (!cy) return;
    cy.zoom({
      level: cy.zoom() * factor,
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
  };
  $('zoom-in').onclick = () => zoomStep(1.3);
  $('zoom-out').onclick = () => zoomStep(1 / 1.3);
  $('zoom-fit').onclick = () => cy?.fit(undefined, 50);
  $('relayout').onclick = () => cy && runLayout();
  updatePhysicsButton();
  $('physics-toggle').onclick = () => {
    physicsFrozen = !physicsFrozen;
    localStorage.setItem('rt-physics-frozen', physicsFrozen ? '1' : '0');
    updatePhysicsButton();
    if (!physicsFrozen) wakePhysics();
    toast(physicsFrozen
      ? 'Physics off — pages stay exactly where they are. New pages still drop in next to their source.'
      : 'Physics on — the map breathes again.');
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) wakePhysics();
  });

  // Select a page or a cluster box, hit Delete/Backspace, and it's pruned
  // from the map (never fires while typing notes or in a dialog).
  document.addEventListener('keydown', async (e) => {
    if (e.key !== 'Delete' && e.key !== 'Backspace') return;
    const t = document.activeElement;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (!cy || !journey) return;
    if (document.querySelector('dialog[open]')) return;
    const selected = cy.nodes(':selected');
    if (!selected.length) return;
    e.preventDefault();
    const pageIds = new Set();
    selected.forEach((n) => {
      if (n.data('isGroup')) {
        n.descendants().forEach((d) => {
          if (!d.data('isGroup')) pageIds.add(d.id());
        });
      } else {
        pageIds.add(n.id());
      }
    });
    if (!pageIds.size) return;
    const what = selected.length === 1 && selected[0].data('isGroup')
      ? `all ${pageIds.size} page${pageIds.size === 1 ? '' : 's'} in “${selected[0].data('label')}”`
      : `${pageIds.size} page${pageIds.size === 1 ? '' : 's'}`;
    if (!window.confirm(`Remove ${what} from the map? Their notes and highlights are deleted too.`)) return;
    const res = await send({ type: 'delete-nodes', nodeIds: [...pageIds] });
    if (res?.error) {
      toast(`Couldn't remove: ${res.error}`);
      return;
    }
    // Reflect immediately rather than waiting for the broadcast round-trip.
    nodes = nodes.filter((n) => !pageIds.has(n.id));
    edges = edges.filter((e) => !pageIds.has(e.from) && !pageIds.has(e.to));
    renderGraph();
    $('empty-state').hidden = nodes.length > 0;
    if (selectedNodeId && pageIds.has(selectedNodeId)) closeDrawer();
    toast(`Removed ${res?.removed ?? pageIds.size} page${pageIds.size === 1 ? '' : 's'}.`);
    scheduleReload();
  });
}

function activateTab(name) {
  document.querySelectorAll('.tab[data-tab]').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('graph-view').style.display = name === 'graph' ? '' : 'none';
  $('timeline-view').hidden = name !== 'timeline';
  $('ask-view').hidden = name !== 'ask';
  if (name === 'graph' && cy) cy.resize();
  // Connector positions can only be measured while the timeline is visible.
  if (name === 'timeline' && journey) renderTimeline();
  if (name === 'ask') $('ask-input').focus();
}

let physicsFrozen = localStorage.getItem('rt-physics-frozen') === '1';

function updatePhysicsButton() {
  $('physics-toggle').textContent = physicsFrozen ? 'Physics: off' : 'Physics: on';
}

// ---------- Edge modal ----------

const EDGE_META = {
  navigated: { title: 'Clicked link', explain: (e) => `You clicked from the first page to the second${e.count > 1 ? ` (${e.count} times)` : ''}.` },
  branched: { title: 'Opened in new tab', explain: () => 'You opened the second page in a new tab from the first.' },
  similar: { title: 'AI connection', explain: (e) => `The AI thinks these pages cover related ground${e.similarity ? ` (similarity ${e.similarity.toFixed(2)})` : ''}.` },
  manual: { title: 'Your connection', explain: () => 'You connected these pages yourself.' },
};

let openEdgeId = null;
const describingEdges = new Set();

function openEdgeModal(edgeId) {
  if (populateEdgeModal(edgeId)) {
    openEdgeId = edgeId;
    $('edge-modal').showModal();
  }
}

// Fills the modal; also called on data refresh so an open modal picks up the
// AI's description when it lands.
function populateEdgeModal(edgeId) {
  const e = edges.find((x) => x.id === edgeId);
  if (!e) return false;
  const a = nodes.find((n) => n.id === e.from);
  const b = nodes.find((n) => n.id === e.to);
  if (!a || !b) return false;

  const meta = EDGE_META[e.type] || EDGE_META.manual;
  $('e-type').textContent = meta.title;
  $('e-explain').textContent = meta.explain(e);
  fillEdgePage($('e-page-a'), a);
  fillEdgePage($('e-page-b'), b);

  const label = $('e-label');
  label.hidden = !e.label;
  label.textContent = e.label ? `“${e.label}”` : '';

  const desc = $('e-desc');
  const describe = $('e-describe');
  if (e.description) {
    describingEdges.delete(e.id);
    desc.hidden = false;
    desc.textContent = e.description;
    describe.hidden = true;
  } else if (describingEdges.has(e.id)) {
    desc.hidden = false;
    desc.textContent = 'The model is writing an explanation…';
    describe.hidden = true;
  } else {
    desc.hidden = true;
    describe.hidden = false;
    describe.onclick = async () => {
      describingEdges.add(e.id);
      populateEdgeModal(e.id);
      await send({ type: 'describe-edge', edgeId: e.id });
    };
  }

  const del = $('e-delete');
  del.hidden = !(e.type === 'similar' || e.type === 'manual');
  del.onclick = async () => {
    await send({ type: 'delete-edge', edgeId: e.id });
    $('edge-modal').close();
  };

  const edit = $('e-edit-label');
  edit.hidden = e.type !== 'manual';
  edit.onclick = async () => {
    const next = window.prompt('Label this connection:', e.label || '');
    if (next === null) return;
    await send({ type: 'set-edge-label', edgeId: e.id, label: next });
  };
  return true;
}

function fillEdgePage(btn, node) {
  btn.textContent = '';
  const img = document.createElement('img');
  img.src = faviconUrl(node.url, 16, node.favIconUrl);
  img.alt = '';
  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = truncate(node.title || node.url, 90);
  const host = document.createElement('span');
  host.className = 'host';
  host.textContent = node.host;
  btn.append(img, title, host);
  btn.onclick = () => {
    $('edge-modal').close();
    selectedNodeId = node.id;
    renderDrawer();
    cy?.elements(':selected').unselect();
    cy?.getElementById(node.id).select();
  };
}

const JOB_VERBS = {
  summarize: (t) => `summarizing ${t ? `“${truncate(t, 60)}”` : 'a page'}`,
  embed: () => 'indexing pages for similarity',
  'similar-label': () => 'labeling a connection',
  connections: () => 'reading pages to find connections',
  synthesize: () => 'writing the journey summary',
  'edge-describe': () => 'explaining a connection',
  hooks: () => 'writing recognizable page handles',
  organize: () => 'organizing Scratch into topics',
  'tangent-scan': () => 'checking for off-theme threads',
};

function renderAiStrip(s) {
  const strip = $('ai-strip');
  const text = $('ai-strip-text');
  const toggle = $('ai-strip-toggle');
  const jobs = (n) => `${n} job${n === 1 ? '' : 's'}`;
  const working = () => {
    const verb = s.current ? (JOB_VERBS[s.current.type] || (() => 'working'))(s.current.title) : 'warming up';
    const left = s.pending ? ` · ${jobs(s.pending)} left` : '';
    return s.ok
      ? `AI working: ${verb}${left}.`
      : `${s.pending} AI job${s.pending === 1 ? '' : 's'} waiting for Ollama to come back.`;
  };
  // Manual AI mode (settings.aiPaused): background work waits for "Run AI".
  let action;
  if (s.aiPaused && s.aiManualRun && (s.pending || s.current)) {
    strip.hidden = false;
    strip.classList.remove('paused');
    text.textContent = `${working()} Stop whenever you need the machine back.`;
    toggle.textContent = 'Stop';
    action = 'stop';
  } else if (s.aiPaused && (s.pending || s.errored || s.current)) {
    strip.hidden = false;
    strip.classList.toggle('paused', !s.current);
    text.textContent = s.current
      ? `${working()} Other AI work waits for you.`
      : `Manual AI: ${jobs(s.pending)} waiting. Nothing runs until you press Run AI.`;
    toggle.textContent = 'Run AI';
    action = 'run';
  } else if (s.pending || s.current) {
    strip.hidden = false;
    strip.classList.remove('paused');
    text.textContent = s.ok
      ? `${working()} This uses your local Ollama. Switch to manual to run AI only when you say so.`
      : working();
    toggle.textContent = 'Manual AI';
    action = 'manual';
  } else {
    strip.hidden = true;
  }
  toggle.hidden = action === 'run' && !s.pending;
  toggle.onclick = async () => {
    if (action === 'manual') {
      await saveSettings({ aiPaused: true });
      toast('Manual AI on: the job Ollama is on will finish, then new AI work waits until you press Run AI.');
    } else if (action === 'run') {
      const res = await send({ type: 'run-ai-now' });
      toast(res.pending ? `Running ${jobs(res.pending)}. AI stops again when the queue is empty.` : 'Nothing waiting.');
    } else if (action === 'stop') {
      await send({ type: 'stop-ai-run' });
      toast('Stopped. The job Ollama is on will finish, then the rest waits.');
    }
    pollJobStatus();
  };
}

async function pollJobStatus() {
  try {
    const s = await send({ type: 'ollama-status', journeyId: journey?.id });
    journeyJobs = s.journeyJobs || {};
    if (journey) {
      updateAiButtons();
      renderSynthesis();
    }
    renderAiStrip(s);
    // The small top-bar text is reserved for things that need a decision.
    const el = $('job-status');
    if (s.errored) {
      el.textContent = `${s.errored} AI job${s.errored === 1 ? '' : 's'} failed — click to retry`;
      el.className = 'job-status err';
      el.title = s.lastError || '';
      el.onclick = async () => {
        await send({ type: 'retry-jobs' });
        toast(s.lastError ? `Retrying. Last error: ${s.lastError}` : 'Retrying failed jobs.');
      };
    } else if (!s.ok && !s.pending) {
      el.textContent = 'Ollama offline';
      el.className = 'job-status';
      el.onclick = null;
    } else {
      el.textContent = '';
      el.onclick = null;
    }
  } catch { /* background asleep or busy; try again next tick */ }
}

// ---------- Synthesis panel ----------

function synthesisCollapsed() {
  return journey && localStorage.getItem(`rt-syncol-${journey.id}`) === '1';
}

function renderSynthesis() {
  const panel = $('synthesis-panel');
  const collapsed = synthesisCollapsed();
  panel.classList.toggle('collapsed', collapsed);
  panel.title = collapsed ? 'Show the journey summary' : '';
  if (journey?.synthesis?.text) {
    panel.hidden = false;
    $('synthesis-body').innerHTML = mdToHtml(journey.synthesis.text);
    $('synthesis-date').textContent = journeyJobs.synthesize
      ? 'updating…'
      : new Date(journey.synthesis.updatedAt).toLocaleString();
  } else if (journeyJobs.synthesize) {
    // Work is in flight but nothing written yet: show that, don't leave the
    // user wondering whether the button did anything.
    panel.hidden = false;
    $('synthesis-date').textContent = '';
    $('synthesis-body').innerHTML =
      '<p class="muted">The model is reading your pages and writing an overview — usually a minute or two. It will appear here.</p>';
  } else {
    panel.hidden = true;
  }
}

function updateAiButtons() {
  const synth = $('synthesize-btn');
  synth.disabled = !!journeyJobs.synthesize;
  synth.textContent = journeyJobs.synthesize ? 'Summarizing…' : 'Summarize journey';
  const sim = $('similarity-btn');
  sim.disabled = !!journeyJobs.connections;
  sim.textContent = journeyJobs.connections ? 'Finding connections…' : 'Find connections';
}

// Tiny, safe markdown renderer: escapes everything, then supports ##/###
// headings, bullets, and **bold** only.
function mdToHtml(md) {
  const esc = md
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (const raw of esc.split('\n')) {
    const line = raw.trim();
    const bold = (s) => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    if (!line) { closeList(); continue; }
    if (line.startsWith('### ')) { closeList(); out.push(`<h3>${bold(line.slice(4))}</h3>`); }
    else if (line.startsWith('## ')) { closeList(); out.push(`<h2>${bold(line.slice(3))}</h2>`); }
    else if (line.startsWith('# ')) { closeList(); out.push(`<h2>${bold(line.slice(2))}</h2>`); }
    else if (/^[-*•]\s+/.test(line)) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push(`<li>${bold(line.replace(/^[-*•]\s+/, ''))}</li>`);
    } else { closeList(); out.push(`<p>${bold(line)}</p>`); }
  }
  closeList();
  return out.join('');
}

// ---------- Graph ----------

const PALETTE = [
  '#2f81f7', '#3fb950', '#d29922', '#a371f7', '#f778ba',
  '#56d4dd', '#e3684c', '#6e7681', '#7ee787', '#79c0ff',
];

function domainColor(domain) {
  let h = 0;
  for (const ch of domain) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function buildElements() {
  const elements = [];
  const cleanHost = (h) => h.replace(/^www\./, '');
  // The domain lens filters here, at the source — group boxes, edges, and
  // counts all follow from the scoped node set with no special cases.
  const scoped = visibleNodes();

  // Two-level clustering: pages group by hostname; hostname boxes nest inside
  // a registrable-domain box only when several distinct hosts share it
  // (wien.gv.at and oesterreich.gv.at stay separate; docs.foo.com and
  // blog.foo.com nest under foo.com).
  const hostCount = new Map();
  const domainHosts = new Map();
  for (const n of scoped) {
    const h = cleanHost(n.host);
    const d = baseDomain(n.host);
    hostCount.set(h, (hostCount.get(h) || 0) + 1);
    if (!domainHosts.has(d)) domainHosts.set(d, new Set());
    domainHosts.get(d).add(h);
  }
  const domainGroups = new Set(
    [...domainHosts.entries()].filter(([, hosts]) => hosts.size >= 2).map(([d]) => d),
  );
  for (const d of domainGroups) {
    elements.push({ data: { id: `domain:${d}`, label: d, isGroup: true, level: 'domain' } });
  }
  for (const [h, count] of hostCount) {
    if (count >= 2) {
      const d = baseDomain(h);
      elements.push({
        data: {
          id: `host:${h}`,
          label: h,
          isGroup: true,
          level: 'host',
          parent: domainGroups.has(d) ? `domain:${d}` : undefined,
        },
      });
    }
  }

  for (const n of scoped) {
    const h = cleanHost(n.host);
    const d = baseDomain(n.host);
    const parent = hostCount.get(h) >= 2
      ? `host:${h}`
      : domainGroups.has(d) ? `domain:${d}` : undefined;
    const size = Math.min(64, 30 + Math.log2(1 + (n.timeSpent || 0) / 20 + n.visits.length) * 7);
    const state = tabMap.activeNodeId === n.id ? 'active' : tabMap.byNode[n.id]?.length ? 'open' : 'parked';
    elements.push({
      data: {
        id: n.id,
        // Hooks are already written to be short (4-9 words) — only the raw
        // title/host fallback needs a hard cap to stay glanceable.
        label: (n.starred ? '★ ' : '') + (n.hook ? truncate(n.hook, 80) : truncate(n.title || n.host, 28)),
        parent,
        color: domainColor(h),
        favicon: faviconUrl(n.url, 32, n.favIconUrl),
        size,
        state,
        starred: !!n.starred,
        domainKey: h,
      },
    });
  }
  const nodeIds = new Set(scoped.map((n) => n.id));
  for (const e of edges) {
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) continue;
    elements.push({
      data: {
        id: e.id,
        source: e.from,
        target: e.to,
        type: e.type,
        label: e.type === 'similar' || e.type === 'manual' ? (e.label || '') : '',
      },
      classes: e.type,
    });
  }
  return elements;
}

function graphStyle() {
  const fg = cssVar('--fg') || '#1f2328';
  const muted = cssVar('--muted') || '#656d76';
  return [
    {
      selector: 'node',
      style: {
        'background-color': cssVar('--card') || '#f6f8fa',
        'background-image': 'data(favicon)',
        'background-fit': 'none',
        'background-width': '62%',
        'background-height': '62%',
        'background-clip': 'node',
        width: 'data(size)',
        height: 'data(size)',
        label: 'data(label)',
        color: fg,
        'font-size': 10,
        'text-valign': 'bottom',
        'text-margin-y': 5,
        'text-wrap': 'wrap',
        'text-max-width': 135,
        'border-width': 3,
        'border-color': 'data(color)',
        'border-opacity': 0.85,
        'transition-property': 'opacity',
        'transition-duration': '0.15s',
      },
    },
    {
      selector: 'node[?isGroup]',
      style: {
        // Literal size overrides: compounds auto-size to their children, but
        // without these the base data(size) mapping warns on every render.
        width: 30,
        height: 30,
        'background-image': 'none',
        'background-color': muted,
        'background-opacity': 0.06,
        'border-width': 1.5,
        'border-style': 'dashed',
        'border-color': muted,
        'border-opacity': 0.7,
        label: 'data(label)',
        color: muted,
        'font-size': 12,
        'font-weight': 700,
        'text-valign': 'top',
        'text-margin-y': -6,
        shape: 'round-rectangle',
      },
    },
    {
      selector: 'node[level="domain"]',
      style: {
        'border-style': 'dotted',
        'border-opacity': 0.45,
        'background-opacity': 0.03,
        'font-size': 11,
        'font-weight': 400,
      },
    },
    {
      selector: 'node[state="open"]',
      style: { 'border-width': 4, 'border-opacity': 1 },
    },
    {
      selector: 'node[state="active"]',
      style: {
        'border-width': 5,
        'border-opacity': 1,
        'border-color': cssVar('--accent') || '#1a7f37',
      },
    },
    {
      // Starred: the pages you marked as the ones that matter.
      selector: 'node[?starred]',
      style: { 'border-width': 5, 'border-opacity': 1, 'border-color': '#d9a441', 'font-weight': 'bold' },
    },
    {
      selector: 'node:selected',
      style: { 'border-width': 4, 'border-opacity': 1, 'border-color': fg },
    },
    {
      selector: 'edge',
      style: {
        width: 2,
        'line-color': muted,
        'line-opacity': 0.55,
        'curve-style': 'bezier',
        'target-arrow-shape': 'triangle',
        'target-arrow-color': muted,
        'arrow-scale': 0.9,
        'font-size': 9.5,
        color: muted,
        label: 'data(label)',
        'text-wrap': 'wrap',
        'text-max-width': 140,
        'text-background-color': cssVar('--bg') || '#fff',
        'text-background-opacity': 0.85,
        'text-background-padding': 2,
        'transition-property': 'opacity',
        'transition-duration': '0.15s',
      },
    },
    { selector: 'edge.branched', style: { 'line-color': '#0969da', 'target-arrow-color': '#0969da' } },
    {
      selector: 'edge.similar',
      style: {
        'line-style': 'dashed',
        'line-color': '#8957e5',
        'target-arrow-shape': 'none',
        'line-opacity': 0.75,
      },
    },
    {
      selector: 'edge.manual',
      style: { 'line-color': '#d4770c', 'target-arrow-shape': 'none', width: 3, 'line-opacity': 0.9 },
    },
    // Hover focus: everything outside the hovered neighborhood fades back.
    { selector: '.dimmed', style: { opacity: 0.13 } },
    { selector: 'edge.spotlit', style: { 'line-opacity': 1, width: 3 } },
    // Legend filter: hidden connection types disappear entirely.
    { selector: '.type-hidden', style: { display: 'none' } },
  ];
}

// ---------- Connection-type filter ----------

// ---------- Domain strip ----------
// One chip per domain in the current view, in the domain's ring color — the
// legend that filters, same interaction as the side panel: click to scope,
// click more to widen, "All" (or emptying the selection) clears. Hovering a
// chip previews its pages through the regular spotlight.

function renderDomainStrip() {
  const strip = $('domain-strip');
  const counts = new Map();
  for (const n of nodes) {
    const key = domainKeyOf(n);
    const entry = counts.get(key);
    if (entry) entry.count += 1;
    else counts.set(key, { count: 1, url: n.url });
  }
  for (const key of [...domainScope]) {
    if (!counts.has(key)) domainScope.delete(key);
  }
  if (counts.size < 2) {
    domainScope.clear();
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  strip.textContent = '';

  const apply = () => {
    renderDomainStrip();
    renderGraph();
    // Bring the reshaped view into frame — and keep it there: the diff path
    // wakes the physics simulation, which goes on nudging pages for a second
    // or so after a single fit would have snapshotted, drifting them
    // off-viewport. Refit a few times across the settle window (late passes
    // are no-ops once everything is calm).
    for (const delay of [60, 450, 1000, 1800]) {
      setTimeout(() => {
        if (cy?.elements().length) cy.fit(undefined, 50);
      }, delay);
    }
  };

  if (domainScope.size) {
    const all = document.createElement('button');
    all.className = 'domain-chip domain-chip-all';
    all.textContent = 'All';
    all.title = 'Clear the domain filter';
    all.onclick = () => {
      domainScope.clear();
      apply();
    };
    strip.appendChild(all);
  }

  const sorted = [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
  for (const [key, info] of sorted) {
    const chip = document.createElement('button');
    const scoped = domainScope.has(key);
    chip.className = 'domain-chip' + (scoped ? ' scoped' : '') +
      (domainScope.size && !scoped ? ' excluded' : '');
    chip.style.setProperty('--chip-color', domainColor(key));
    chip.title = scoped
      ? `Showing ${key} — click to remove it from the filter`
      : `Show only ${key}${domainScope.size ? ' (and the other selected domains)' : ''}`;
    const icon = document.createElement('img');
    icon.src = faviconUrl(info.url, 16);
    icon.alt = '';
    const name = document.createElement('span');
    name.className = 'domain-chip-name';
    name.textContent = key;
    const count = document.createElement('span');
    count.className = 'domain-chip-count';
    count.textContent = info.count;
    chip.append(icon, name, count);
    chip.onclick = () => {
      if (domainScope.has(key)) domainScope.delete(key);
      else domainScope.add(key);
      apply();
    };
    chip.onmouseenter = () => {
      if (!cy || previewActive) return;
      const mine = cy.nodes(`[domainKey = "${key}"]`);
      if (mine.length) spotlight(mine.union(mine.ancestors()));
    };
    chip.onmouseleave = clearSpotlight;
    strip.appendChild(chip);
  }
}

let hiddenEdgeTypes = new Set(JSON.parse(localStorage.getItem('rt-hidden-edges') || '[]'));

function applyEdgeFilter() {
  if (!cy) return;
  cy.batch(() => {
    cy.edges().forEach((e) => {
      e.toggleClass('type-hidden', hiddenEdgeTypes.has(e.data('type')));
    });
  });
}

// ---------- Hover focus ----------
// Deliberate hovers only: the spotlight waits before engaging so sweeping
// the cursor across the map doesn't strobe.

const SPOTLIGHT_DELAY = 300;
let spotlightTimer = null;

function scheduleSpotlight(buildFocus) {
  if (previewActive) return; // split preview owns the dimming right now
  clearTimeout(spotlightTimer);
  spotlightTimer = setTimeout(() => spotlight(buildFocus()), SPOTLIGHT_DELAY);
}

function spotlight(focus) {
  cy.batch(() => {
    cy.elements().addClass('dimmed');
    focus.removeClass('dimmed');
    focus.edges().addClass('spotlit');
  });
}

function clearSpotlight() {
  clearTimeout(spotlightTimer);
  spotlightTimer = null;
  if (previewActive) return; // hover-out must not clear the split preview
  if (!cy) return;
  cy.batch(() => {
    cy.elements().removeClass('dimmed spotlit');
  });
}

function renderGraph() {
  const elements = buildElements();
  const signature = elements.map((el) => el.data.id).sort().join(',');

  if (!cy) {
    cy = cytoscape({
      container: $('cy'),
      elements,
      style: graphStyle(),
      minZoom: 0.08,
      maxZoom: 2.5,
    });
    cy.on('tap', 'node[!isGroup]', (evt) => onNodeTap(evt.target.id()));
    cy.on('tap', 'edge', (evt) => openEdgeModal(evt.target.id()));
    cy.on('tap', (evt) => {
      if (evt.target === cy) {
        closeDrawer();
        cancelConnectMode();
      }
    });
    cy.on('grab', 'node', (evt) => { grabbedId = evt.target.id(); wakePhysics(); });
    cy.on('drag', 'node', () => wakePhysics());
    cy.on('free', 'node', () => { grabbedId = null; wakePhysics(); });
    // Hover a page: spotlight it, its connections, and what they connect to.
    cy.on('mouseover', 'node[!isGroup]', (evt) => {
      const n = evt.target;
      scheduleSpotlight(() => {
        const hood = n.closedNeighborhood();
        return hood.union(hood.nodes().ancestors());
      });
    });
    // Hover a connection: spotlight it and its two pages.
    cy.on('mouseover', 'edge', (evt) => {
      const e = evt.target;
      scheduleSpotlight(() => {
        const ends = e.connectedNodes();
        return e.union(ends).union(ends.ancestors());
      });
    });
    cy.on('mouseout', 'node[!isGroup]', clearSpotlight);
    cy.on('mouseout', 'edge', clearSpotlight);
    runLayout();
    graphSignature = signature;
    applyEdgeFilter();
    return;
  }

  if (signature !== graphSignature) {
    // Elements may vanish mid-hover and never fire mouseout; don't leave the
    // map stuck dimmed.
    clearSpotlight();
    // Diff instead of rebuilding, so pages you've already placed don't get
    // scrambled every time a new one arrives.
    const hadElements = cy.elements().length > 0;
    const existingIds = new Set(cy.elements().map((el) => el.id()));
    const addedEls = elements.filter((el) => !existingIds.has(el.data.id));
    cy.add(addedEls);
    for (const el of elements) {
      if (!existingIds.has(el.data.id)) continue;
      const ex = cy.getElementById(el.data.id);
      if (!ex.length) continue;
      if (ex.isNode()) {
        const newParent = el.data.parent ?? null;
        if ((ex.data('parent') ?? null) !== newParent) ex.move({ parent: newParent });
      }
      const { parent, ...rest } = el.data;
      ex.data(rest);
    }
    const incoming = new Set(elements.map((el) => el.data.id));
    cy.elements().filter((el) => !incoming.has(el.id())).remove();
    if (hadElements) {
      // Drop new pages next to what they link from and let the physics
      // spread them out — no full re-arrangement, no scrambling.
      placeNewNodes(addedEls);
      wakePhysics();
    } else {
      runLayout();
    }
    graphSignature = signature;
  } else {
    // Structure unchanged: refresh labels/sizes in place, keep positions.
    for (const el of elements) {
      const existing = cy.getElementById(el.data.id);
      if (existing.length) {
        const { parent, ...rest } = el.data;
        existing.data(rest);
      }
    }
  }
  if (selectedNodeId) cy.getElementById(selectedNodeId).select();
  applyEdgeFilter();
  if (previewActive) applyPreviewDim();
}

// Full arrangement from scratch (first render and the Rearrange button). Day-to-day
// movement is handled by the gentle physics below, not by re-running this.
function runLayout() {
  physicsPaused = true;
  let layout;
  try {
    layout = cy.layout({
      name: 'fcose',
      quality: 'default',
      animate: true,
      animationDuration: 450,
      randomize: true,
      fit: true,
      padding: 50,
      nodeDimensionsIncludeLabels: true,
      idealEdgeLength: 110,
    });
  } catch {
    layout = cy.layout({ name: 'cose', animate: false, padding: 50 });
  }
  layout.one('layoutstop', () => {
    // fit-to-viewport on a handful of nodes zooms in absurdly; keep it sane.
    if (cy.zoom() > 1.2) {
      cy.zoom(1.2);
      cy.center();
    }
    physicsPaused = false;
    wakePhysics();
  });
  layout.run();
}

// New pages start next to a page they're connected to; the physics finds
// them room from there.
function placeNewNodes(addedEls) {
  for (const el of addedEls) {
    if (el.data.isGroup || el.data.source) continue;
    const node = cy.getElementById(el.data.id);
    if (!node.length) continue;
    const neighbor = node.neighborhood('node').filter((n) => !n.data('isGroup')).first();
    const angle = Math.random() * Math.PI * 2;
    if (neighbor && neighbor.length) {
      const p = neighbor.position();
      node.position({ x: p.x + Math.cos(angle) * 130, y: p.y + Math.sin(angle) * 130 });
    } else {
      const ext = cy.extent();
      node.position({
        x: (ext.x1 + ext.x2) / 2 + Math.cos(angle) * 100,
        y: (ext.y1 + ext.y2) / 2 + Math.sin(angle) * 100,
      });
    }
  }
}

// ---------- Gentle physics (Corral-style relaxation) ----------
// After the initial arrangement, a soft simulation keeps the map organic:
// pages keep breathing room (label-aware rectangles), edges act as loose
// springs, cluster-mates reel back together — with dead zones between the
// forces so they never fight. The loop sleeps once everything settles and
// wakes on any change or drag.

let physicsPaused = false;
let physicsRAF = null;
let calmFrames = 0;
let grabbedId = null;

const PHYS = {
  gap: 18,       // min air between page rectangles
  maxPush: 3.2,  // px per frame per pair — separation always wins
  unitPad: 16,   // cluster bbox padding
  unitGap: 36,   // mandatory air between cluster boxes
  unitPush: 3.0,
  // Springs act between whole units across clear air beyond a dead zone.
  springDead: { navigated: 60, branched: 60, manual: 90, similar: 130 },
  springK: 0.03,
  maxPull: 1.2,
  compactK: 0.06, // members drift back toward their cluster's centroid
  maxCompact: 1.6,
  frameBudget: 1800, // hard stop per wake — never simulate forever
};

let physicsFrames = 0;

function wakePhysics() {
  if (physicsFrozen) return;
  calmFrames = 0;
  physicsFrames = 0;
  if (!physicsRAF && cy && !physicsPaused) physicsRAF = requestAnimationFrame(stepPhysics);
}

function stepPhysics() {
  physicsRAF = null;
  if (!cy || physicsPaused || physicsFrozen || document.hidden) return;
  if (++physicsFrames > PHYS.frameBudget) return; // never simulate forever

  const kids = cy.nodes().filter((n) => !n.data('isGroup'));
  const rects = kids.map((n) => {
    const p = n.position();
    const size = n.data('size') || 30;
    const w = Math.max(size + 10, 143); // labels hang below, up to ~135px wide
    const h = size + 48;                // …and can wrap to three lines now
    return { n, id: n.id(), x: p.x - w / 2, y: p.y - size / 2 - 2, w, h, dx: 0, dy: 0 };
  });
  const byId = new Map(rects.map((r) => [r.id, r]));

  // Pairwise separation.
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + PHYS.gap;
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + PHYS.gap;
      if (ox > 0 && oy > 0) {
        if (ox < oy) {
          const dir = a.x + a.w / 2 < b.x + b.w / 2 ? -1 : 1;
          const push = Math.min(ox * 0.5, PHYS.maxPush);
          a.dx += dir * push;
          b.dx -= dir * push;
        } else {
          const dir = a.y + a.h / 2 < b.y + b.h / 2 ? -1 : 1;
          const push = Math.min(oy * 0.5, PHYS.maxPush);
          a.dy += dir * push;
          b.dy -= dir * push;
        }
      }
    }
  }

  // Units: each page belongs to its innermost cluster (or stands alone).
  // All cross-cluster forces act on units as wholes — a page is never
  // dragged out of its cluster, clusters stay compact, and boxes can't
  // tear open or shove unrelated clusters into the distance.
  const units = new Map();
  for (const r of rects) {
    const key = r.n.data('parent') || `solo:${r.id}`;
    if (!units.has(key)) units.set(key, { members: [], isSolo: !r.n.data('parent') });
    units.get(key).members.push(r);
  }
  const unitOfNode = new Map();
  for (const [key, u] of units) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    let sx = 0, sy = 0;
    for (const m of u.members) {
      x1 = Math.min(x1, m.x);
      y1 = Math.min(y1, m.y);
      x2 = Math.max(x2, m.x + m.w);
      y2 = Math.max(y2, m.y + m.h);
      sx += m.x + m.w / 2;
      sy += m.y + m.h / 2;
      unitOfNode.set(m.id, key);
    }
    const pad = u.isSolo ? 0 : PHYS.unitPad;
    u.x = x1 - pad;
    u.y = y1 - pad;
    u.w = x2 - x1 + 2 * pad;
    u.h = y2 - y1 + 2 * pad;
    u.cx = sx / u.members.length;
    u.cy = sy / u.members.length;
  }

  // Compactness: members drift back toward their cluster's centroid, so a
  // cluster's box has a bounded size.
  for (const u of units.values()) {
    if (u.members.length < 2) continue;
    const radius = 40 + 30 * Math.sqrt(u.members.length);
    for (const m of u.members) {
      const dx = u.cx - (m.x + m.w / 2);
      const dy = u.cy - (m.y + m.h / 2);
      const d = Math.hypot(dx, dy);
      if (d > radius) {
        const pull = Math.min((d - radius) * PHYS.compactK, PHYS.maxCompact);
        m.dx += (dx / d) * pull;
        m.dy += (dy / d) * pull;
      }
    }
  }

  // Springs between units, aggregated over their cross edges: related
  // clusters hover near each other, but only across clear air.
  const airBetween = (A, B) => {
    const gx = Math.max(A.x, B.x) - Math.min(A.x + A.w, B.x + B.w);
    const gy = Math.max(A.y, B.y) - Math.min(A.y + A.h, B.y + B.h);
    return Math.max(gx, gy, 0);
  };
  const pairSprings = new Map();
  cy.edges().forEach((e) => {
    if (e.hasClass('type-hidden')) return; // filtered-out connections don't pull
    const ua = unitOfNode.get(e.source().id());
    const ub = unitOfNode.get(e.target().id());
    if (!ua || !ub || ua === ub) return;
    const key = ua < ub ? `${ua}|${ub}` : `${ub}|${ua}`;
    const dead = PHYS.springDead[e.data('type')] || 90;
    const cur = pairSprings.get(key);
    if (!cur || dead < cur.dead) pairSprings.set(key, { a: ua, b: ub, dead });
  });
  for (const { a, b, dead } of pairSprings.values()) {
    const A = units.get(a);
    const B = units.get(b);
    const air = airBetween(A, B);
    if (air > dead) {
      const pull = Math.min((air - dead) * PHYS.springK, PHYS.maxPull);
      const dx = B.cx - A.cx;
      const dy = B.cy - A.cy;
      const d = Math.hypot(dx, dy) || 1;
      for (const m of A.members) { m.dx += (dx / d) * pull; m.dy += (dy / d) * pull; }
      for (const m of B.members) { m.dx -= (dx / d) * pull; m.dy -= (dy / d) * pull; }
    }
  }

  // Unit separation: boxes (and boxes vs loose pages) never overlap.
  const unitList = [...units.values()];
  for (let i = 0; i < unitList.length; i++) {
    for (let j = i + 1; j < unitList.length; j++) {
      const A = unitList[i];
      const B = unitList[j];
      if (A.isSolo && B.isSolo) continue; // plain node pairs handled above
      const ox = Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x) + PHYS.unitGap;
      const oy = Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y) + PHYS.unitGap;
      if (ox > 0 && oy > 0) {
        const push = Math.min((ox < oy ? ox : oy) * 0.5, PHYS.unitPush);
        if (ox < oy) {
          const dir = A.cx < B.cx ? -1 : 1;
          for (const m of A.members) m.dx += dir * push;
          for (const m of B.members) m.dx -= dir * push;
        } else {
          const dir = A.cy < B.cy ? -1 : 1;
          for (const m of A.members) m.dy += dir * push;
          for (const m of B.members) m.dy -= dir * push;
        }
      }
    }
  }

  // Apply, skipping whatever the user is holding.
  let maxMove = 0;
  cy.startBatch();
  for (const r of rects) {
    if (r.id === grabbedId || (!r.dx && !r.dy)) continue;
    // Clamp so a pile-up of springs can never out-muscle separation.
    const dx = Math.max(-4, Math.min(4, r.dx));
    const dy = Math.max(-4, Math.min(4, r.dy));
    const p = r.n.position();
    r.n.position({ x: p.x + dx, y: p.y + dy });
    maxMove = Math.max(maxMove, Math.abs(dx), Math.abs(dy));
  }
  cy.endBatch();

  calmFrames = maxMove < 0.08 ? calmFrames + 1 : 0;
  if (calmFrames < 40) physicsRAF = requestAnimationFrame(stepPhysics);
}

function onNodeTap(nodeId) {
  if (connectFromId && connectFromId !== nodeId) {
    finishManualEdge(nodeId);
    return;
  }
  selectedNodeId = nodeId;
  renderDrawer();
}

// ---------- Manual connections ----------

function startConnectMode() {
  connectFromId = selectedNodeId;
  $('connect-banner').hidden = false;
}

function cancelConnectMode() {
  connectFromId = null;
  $('connect-banner').hidden = true;
}

async function finishManualEdge(toId) {
  const label = window.prompt('How are these pages connected? (optional label)') ?? '';
  await send({ type: 'add-manual-edge', journeyId: journey.id, from: connectFromId, to: toId, label });
  cancelConnectMode();
  toast('Connection added.');
}

// ---------- Drawer ----------

function wireDrawer() {
  $('drawer-close').onclick = closeDrawer;
  $('d-goto').onclick = () => send({ type: 'focus-node', nodeId: selectedNodeId });
  $('d-star').onclick = async () => {
    const node = nodes.find((n) => n.id === selectedNodeId);
    if (!node) return;
    node.starred = !node.starred;
    renderDrawer();
    renderStarred();
    await send({ type: 'node-star', nodeId: node.id, starred: node.starred });
  };
  $('d-connect').onclick = startConnectMode;
  $('d-resummarize').onclick = async () => {
    await send({ type: 'resummarize', nodeId: selectedNodeId });
    toast('Queued for re-summarization.');
  };
  $('d-delete').onclick = async () => {
    if (!window.confirm('Remove this page and its connections from the journey?')) return;
    await send({ type: 'delete-node', nodeId: selectedNodeId });
    closeDrawer();
  };

  let noteTimer = null;
  $('d-notes').addEventListener('input', () => {
    const nodeId = selectedNodeId;
    const notes = $('d-notes').value;
    const node = nodes.find((n) => n.id === nodeId);
    if (node) node.notes = notes;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => send({ type: 'save-note', nodeId, notes }), 500);
  });
}

function closeDrawer() {
  selectedNodeId = null;
  $('drawer').hidden = true;
  cy?.elements(':selected').unselect();
}

function renderDrawer() {
  const node = nodes.find((n) => n.id === selectedNodeId);
  if (!node) { closeDrawer(); return; }
  $('drawer').hidden = false;

  $('d-favicon').src = faviconUrl(node.url, 32, node.favIconUrl);
  $('d-title').textContent = node.title || node.url;
  $('d-title').href = node.url;
  $('d-star').textContent = node.starred ? '★' : '☆';
  $('d-star').classList.toggle('on', !!node.starred);
  $('d-star').title = node.starred ? 'Starred: click to unstar' : 'Star this page so it’s easy to find again';
  $('d-meta').textContent =
    `${node.host} · ${node.visits.length} visit${node.visits.length === 1 ? '' : 's'} · ${formatDuration(node.timeSpent)} reading`;

  const hook = $('d-hook');
  hook.hidden = !node.hook;
  hook.textContent = node.hook || '';

  const thumb = $('d-thumb');
  thumb.hidden = !node.thumb;
  if (node.thumb) thumb.src = node.thumb;

  const tags = $('d-tags');
  tags.textContent = '';
  for (const t of node.tags || []) {
    const chip = document.createElement('span');
    chip.className = 'tag';
    chip.textContent = t;
    tags.appendChild(chip);
  }

  const summary = $('d-summary');
  summary.textContent = '';
  if (node.summary?.length) {
    for (const b of node.summary) {
      const li = document.createElement('li');
      li.textContent = b;
      summary.appendChild(li);
    }
  } else {
    const li = document.createElement('li');
    li.className = 'muted';
    if (!node.text && !node.excerpt) {
      li.textContent = 'No text captured for this page.';
    } else if (scratchLiteActive) {
      li.textContent = 'Scratch pages skip summaries to save compute — Redo summarizes just this page; promoting the topic to a workspace summarizes everything.';
    } else {
      li.textContent = 'Waiting for Ollama to summarize…';
    }
    summary.appendChild(li);
  }

  if (document.activeElement !== $('d-notes')) $('d-notes').value = node.notes || '';

  const hl = $('d-highlights');
  hl.textContent = '';
  if (node.highlights?.length) {
    hl.className = '';
    for (const h of node.highlights) {
      const div = document.createElement('div');
      div.className = 'highlight';
      div.textContent = h.text;
      hl.appendChild(div);
    }
  } else {
    hl.className = 'muted small';
    hl.textContent = 'Select text on the page → right-click → “Save passage as evidence”.';
  }

  const conns = $('d-connections');
  conns.textContent = '';
  const related = edges.filter((e) => e.from === node.id || e.to === node.id);
  if (!related.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No connections yet.';
    conns.appendChild(li);
  }
  for (const e of related) {
    const otherId = e.from === node.id ? e.to : e.from;
    const other = nodes.find((n) => n.id === otherId);
    if (!other) continue;
    const li = document.createElement('li');
    const type = document.createElement('span');
    type.className = `etype ${e.type}`;
    type.textContent = { navigated: 'link', branched: 'new tab', similar: 'AI', manual: 'yours' }[e.type] || e.type;
    type.title = EDGE_META[e.type]?.title || e.type;
    const link = document.createElement('a');
    link.textContent = truncate(other.title || other.host, 42);
    link.onclick = () => { selectedNodeId = otherId; renderDrawer(); cy?.elements(':selected').unselect(); cy?.getElementById(otherId).select(); };
    li.append(type, link);
    if (e.label) {
      const lab = document.createElement('span');
      lab.className = 'elabel';
      lab.textContent = `— ${e.label}`;
      li.appendChild(lab);
    }
    if (e.type === 'similar' || e.type === 'manual') {
      const del = document.createElement('button');
      del.className = 'ghost';
      del.textContent = 'remove';
      del.title = 'Remove this connection';
      del.onclick = () => send({ type: 'delete-edge', edgeId: e.id });
      li.appendChild(del);
    }
    conns.appendChild(li);
  }
}

// ---------- Ask this workspace ----------
//
// A conversation grounded in everything the trail holds for this workspace:
// every page, its summary and tags, the notes you typed, the passages you
// highlighted, and how the pages reach each other. The model cites pages by
// number; those citations render as buttons that open the page's drawer, so
// "which link do I need for the paperwork?" ends one click from the page.
//
// Threads are per workspace and survive a reload (localStorage). The page list
// is re-read on every send, so a thread picked up tomorrow sees today's pages.

let askThread = []; // [{ q, a, refs: {n: {id,title,host,url}}, error, hint }]
let askAbort = null;
let askStreamEl = null;

const askKey = (id) => `rt-ask-${id}`;

function loadAskThread(journeyId) {
  askAbort?.abort();
  askAbort = null;
  try {
    const raw = JSON.parse(localStorage.getItem(askKey(journeyId)) || '[]');
    askThread = Array.isArray(raw) ? raw : [];
  } catch {
    askThread = [];
  }
  setAskBusy(false);
  renderAsk();
}

function saveAskThread() {
  if (!journey) return;
  // Persist the transcript only — the page snapshot behind it is rebuilt on
  // every send, and DOM references must never reach JSON.
  const plain = askThread
    .slice(-20)
    .map((t) => ({ q: t.q, a: t.a, refs: t.refs, error: t.error, hint: t.hint }));
  try {
    localStorage.setItem(askKey(journey.id), JSON.stringify(plain));
  } catch { /* quota — the transcript is a convenience, not data */ }
}

function wireAsk() {
  const form = $('ask-form');
  const input = $('ask-input');
  form.onsubmit = (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q) return;
    input.value = '';
    askQuestion(q);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  $('ask-stop').onclick = () => askAbort?.abort();
  $('ask-clear').onclick = () => {
    askAbort?.abort();
    askThread = [];
    saveAskThread();
    renderAsk();
  };
}

function setAskBusy(busy) {
  $('ask-send').disabled = busy;
  $('ask-send').textContent = busy ? 'Thinking…' : 'Ask';
  $('ask-stop').hidden = !busy;
}

async function askQuestion(question) {
  if (askAbort) return; // one answer at a time
  if (!journey || !nodes.length) {
    toast('Nothing captured in this workspace yet — browse a little first.');
    return;
  }
  // Snapshot the page list: citation [n] means "position n in this array", and
  // pages captured mid-answer must not shift the numbering underneath it.
  const pages = nodes;
  const turn = { q: question, a: '', refs: {}, _pages: pages, streaming: true };
  askThread.push(turn);
  renderAsk();

  const abort = new AbortController();
  askAbort = abort;
  setAskBusy(true);

  try {
    const topicName = isScratchJourney(journey) && selectedTopicId
      ? (topics.find((t) => t.id === selectedTopicId)?.name || '')
      : '';
    const index = buildIndexBlock(journey, pages, edges, { topicName });
    const { text: detail } = await buildDetailBlock(pages, question);

    // Failed turns are left out — a transcript full of "Ollama was offline"
    // teaches the model nothing — and only the recent ones ride along, so a
    // long conversation doesn't crowd out the trail itself.
    const history = askThread.slice(0, -1).filter((t) => t.a && !t.error).slice(-6);
    const messages = [{ role: 'system', content: ASK_SYSTEM_PROMPT }];
    history.forEach((t, i) => {
      // The whole trail rides on the first user turn only; later turns add the
      // pages that matter for their own question.
      messages.push({ role: 'user', content: (i === 0 ? `${index}\n\n` : '') + `Question: ${t.q}` });
      messages.push({ role: 'assistant', content: t.a });
    });
    messages.push({
      role: 'user',
      content: (history.length ? '' : `${index}\n\n`)
        + (detail ? `${detail}\n\n` : '') + `Question: ${question}`,
    });

    let frame = 0;
    const res = await chatStream(messages, {
      temperature: 0.2,
      // the trail + the question needs real room; chatStream's shared window (16k) covers it
      signal: abort.signal,
      onDelta: (_piece, full) => {
        turn.a = full;
        if (frame) return;
        frame = requestAnimationFrame(() => { frame = 0; paintAskAnswer(turn); });
      },
    });
    cancelAnimationFrame(frame);
    if (res.ok) {
      turn.a = res.text || turn.a;
      if (res.aborted && turn.a) turn.a += '\n\n_(stopped)_';
      if (!turn.a) turn.error = 'Stopped before the model said anything.';
    } else {
      turn.error = res.error;
      turn.hint = res.hint;
    }
  } catch (e) {
    turn.error = String(e?.message || e);
  } finally {
    turn.streaming = false;
    turn.refs = citedRefs(turn);
    askAbort = null;
    setAskBusy(false);
    saveAskThread();
    renderAsk();
  }
}

// Which pages an answer actually cited, resolved against the snapshot it was
// written from, so restored transcripts keep working links.
function citedRefs(turn) {
  const refs = { ...(turn.refs || {}) };
  for (const m of (turn.a || '').matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1]);
    const node = turn._pages?.[n - 1];
    if (node) refs[n] = { id: node.id, title: node.title || node.url, host: node.host, url: node.url };
  }
  return refs;
}

function refFor(turn, n) {
  const node = turn._pages?.[n - 1];
  if (node) return { id: node.id, title: node.title || node.url, host: node.host, url: node.url };
  return turn.refs?.[n] || null;
}

// Citations become buttons: clicking one opens that page's drawer beside the
// conversation (the drawer's "Go to tab" is the actual jump).
function askAnswerHtml(turn) {
  return mdToHtml(turn.a).replace(/\[(\d+)\]/g, (whole, digits) => {
    const n = Number(digits);
    const ref = refFor(turn, n);
    if (!ref) return whole;
    const label = (ref.title || ref.host)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    return `<button class="cite" data-node="${ref.id}" title="${label}">${n}</button>`;
  });
}

function wireCitations(el) {
  for (const btn of el.querySelectorAll('.cite')) {
    btn.onclick = () => openAskSource(btn.dataset.node);
  }
}

function openAskSource(nodeId) {
  if (!nodes.some((n) => n.id === nodeId)) {
    toast('That page is no longer in this workspace.');
    return;
  }
  selectedNodeId = nodeId;
  renderDrawer();
  cy?.elements(':selected').unselect();
  cy?.getElementById(nodeId).select();
}

// Repaint just the streaming answer, leaving the rest of the thread (and the
// user's scroll position) alone.
function paintAskAnswer(turn) {
  if (!askStreamEl || !turn.streaming) return;
  askStreamEl.innerHTML = askAnswerHtml(turn);
  wireCitations(askStreamEl);
  const thread = $('ask-thread');
  const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120;
  if (atBottom) thread.scrollTop = thread.scrollHeight;
}

function askTurnEl(turn) {
  const wrap = document.createElement('div');
  wrap.className = 'ask-turn';

  const q = document.createElement('div');
  q.className = 'ask-q';
  q.textContent = turn.q;
  wrap.appendChild(q);

  if (turn.error) {
    const err = document.createElement('div');
    err.className = 'ask-error';
    err.textContent = turn.error + (turn.hint ? ` ${turn.hint}` : '');
    wrap.appendChild(err);
  }

  const a = document.createElement('div');
  a.className = 'ask-a md';
  if (turn.a) {
    a.innerHTML = askAnswerHtml(turn);
    wireCitations(a);
  } else if (turn.streaming) {
    a.innerHTML = '<p class="muted">Reading your trail…</p>';
  }
  if (turn.a || turn.streaming) wrap.appendChild(a);
  if (turn.streaming) askStreamEl = a;

  const cited = Object.entries(turn.refs || {}).sort((x, y) => Number(x[0]) - Number(y[0]));
  if (cited.length && !turn.streaming) {
    const sources = document.createElement('div');
    sources.className = 'ask-sources';
    for (const [n, ref] of cited) {
      const chip = document.createElement('span');
      chip.className = 'ask-source';
      const img = document.createElement('img');
      img.src = faviconUrl(ref.url, 16);
      img.alt = '';
      const label = document.createElement('button');
      label.className = 'ask-source-label';
      label.textContent = `${n}. ${truncate(ref.title || ref.host, 52)}`;
      label.title = `${ref.title}\n${ref.url}`;
      label.onclick = () => openAskSource(ref.id);
      const go = document.createElement('button');
      go.className = 'ask-source-go';
      go.textContent = '↗';
      go.title = 'Open this page — switches to its tab, or reopens it';
      go.onclick = () => send({ type: 'focus-node', nodeId: ref.id });
      chip.append(img, label, go);
      sources.appendChild(chip);
    }
    wrap.appendChild(sources);
  }
  return wrap;
}

const ASK_STARTERS = [
  'Which page should I go to next, and why?',
  'What have I actually learned so far?',
  'What am I still missing?',
];

function askEmptyEl() {
  const el = document.createElement('div');
  el.className = 'ask-empty';
  const p = document.createElement('p');
  p.textContent = nodes.length
    ? 'Ask anything about this research. The model reads every page on the trail — summaries, your notes, your highlights, and how the pages link — and answers with links back to the pages it used.'
    : 'Nothing captured in this workspace yet. Browse a little, then come back and ask.';
  el.appendChild(p);
  if (nodes.length) {
    const row = document.createElement('div');
    row.className = 'ask-starters';
    for (const s of ASK_STARTERS) {
      const btn = document.createElement('button');
      btn.textContent = s;
      btn.onclick = () => askQuestion(s);
      row.appendChild(btn);
    }
    el.appendChild(row);
  }
  return el;
}

function renderAsk() {
  const thread = $('ask-thread');
  askStreamEl = null;
  thread.textContent = '';
  if (!askThread.length) {
    thread.appendChild(askEmptyEl());
  } else {
    for (const turn of askThread) thread.appendChild(askTurnEl(turn));
  }
  thread.scrollTop = thread.scrollHeight;
  renderAskContext();
}

function renderAskContext() {
  const withNotes = nodes.filter((n) => n.notes?.trim()).length;
  const highlights = nodes.reduce((sum, n) => sum + (n.highlights?.length || 0), 0);
  const summarized = nodes.filter((n) => n.summary?.length).length;
  const bits = [`${nodes.length} page${nodes.length === 1 ? '' : 's'}`];
  if (summarized) bits.push(`${summarized} summarized`);
  if (withNotes) bits.push(`${withNotes} with your notes`);
  if (highlights) bits.push(`${highlights} highlight${highlights === 1 ? '' : 's'}`);
  $('ask-context').textContent = journey
    ? `Reading “${journey.name}” — ${bits.join(' · ')}.`
    : '';
}

// ---------- Timeline ----------

function renderTimeline() {
  const container = $('timeline-view');
  container.textContent = '';
  const visits = [];
  // The domain lens applies here too — one filter, both views agree.
  for (const n of visibleNodes()) {
    for (const v of n.visits) visits.push({ at: v.at, from: v.from, node: n });
  }
  visits.sort((a, b) => a.at - b.at);

  if (!visits.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = 'No visits recorded yet.';
    container.appendChild(p);
    return;
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edgeType = new Map();
  for (const e of edges) edgeType.set(`${e.from}|${e.to}`, e.type);

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.id = 'tl-svg';
  container.appendChild(svg);

  // Provenance is resolved in chronological order ("from" points at the
  // most recent earlier visit of the source page)…
  const items = visits.map((v) => ({ v, fromIdx: null, adjacent: false, branched: false }));
  const lastIdxByNode = new Map();
  items.forEach((item, i) => {
    const v = item.v;
    item.branched = !!(v.from && edgeType.get(`${v.from}|${v.node.id}`) === 'branched');
    if (v.from != null && lastIdxByNode.has(v.from)) {
      item.fromIdx = lastIdxByNode.get(v.from);
      item.adjacent = item.fromIdx === i - 1;
    }
    lastIdxByNode.set(v.node.id, i);
  });
  // …then rendered newest-first: reading down the page goes back in time.
  items.reverse();
  const oldToNew = [];
  items.forEach((item, i) => { oldToNew[items.length - 1 - i] = i; });
  for (const item of items) {
    if (item.fromIdx != null) item.fromIdx = oldToNew[item.fromIdx];
  }

  // Each entry gets a site-colored dot on a left rail; real relationships
  // (clicked from / branched from) are drawn as connectors between dots.
  const entryMeta = [];
  let lastDay = '';
  items.forEach((item) => {
    const v = item.v;
    const day = new Date(v.at).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
    if (day !== lastDay) {
      const h = document.createElement('div');
      h.className = 'tl-day';
      h.textContent = day;
      container.appendChild(h);
      lastDay = day;
    }
    const entry = document.createElement('div');
    entry.className = 'tl-entry';
    entry.onclick = () => { selectedNodeId = v.node.id; renderDrawer(); };

    const dot = document.createElement('span');
    dot.className = 'tl-dot';
    dot.style.background = domainColor(v.node.host.replace(/^www\./, ''));

    const time = document.createElement('span');
    time.className = 'tl-time';
    time.textContent = new Date(v.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

    const icon = document.createElement('img');
    icon.src = faviconUrl(v.node.url, 16, v.node.favIconUrl);
    icon.alt = '';

    const main = document.createElement('div');
    main.className = 'tl-main';
    const title = document.createElement('div');
    title.className = 'tl-title';
    title.textContent = (v.node.starred ? '★ ' : '') + (v.node.title || v.node.url);
    main.appendChild(title);

    if (v.from && byId.has(v.from)) {
      const from = document.createElement('div');
      from.className = 'tl-from';
      from.innerHTML = item.branched ? '<span class="branch">new tab from</span> ' : 'from ';
      from.appendChild(document.createTextNode(truncate(byId.get(v.from).title || byId.get(v.from).host, 60)));
      main.appendChild(from);
    }
    entry.append(dot, time, icon, main);
    container.appendChild(entry);

    entryMeta.push({ el: entry, fromIdx: item.fromIdx, adjacent: item.adjacent, branched: item.branched });
  });

  drawTimelineConnectors(container, svg, entryMeta);
}

function drawTimelineConnectors(container, svg, entryMeta) {
  // Dot centers in container coordinates (dot is 11px + 2px border, left:-26, top:13).
  const pts = entryMeta.map((m) => ({
    x: m.el.offsetLeft - 26 + 7.5,
    y: m.el.offsetTop + 13 + 7.5,
  }));
  const w = 80;
  const h = container.scrollHeight;
  svg.setAttribute('width', w);
  svg.setAttribute('height', h);
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

  const muted = cssVar('--muted') || '#888';
  const parts = [];
  for (let i = 0; i < entryMeta.length; i++) {
    const m = entryMeta[i];
    if (m.fromIdx == null) continue;
    const a = pts[m.fromIdx];
    const b = pts[i];
    const color = m.branched ? '#0969da' : muted;
    // Direction-agnostic: with newest-first ordering, the source sits BELOW
    // its destination, so offsets/bulges derive from the actual geometry.
    const dir = b.y > a.y ? 1 : -1;
    if (m.adjacent) {
      // Came straight from the neighboring entry: a plain segment on the rail.
      parts.push(`<line x1="${a.x}" y1="${a.y + 9 * dir}" x2="${b.x}" y2="${b.y - 9 * dir}" stroke="${color}" stroke-width="2" opacity="0.6"/>`);
    } else {
      // A jump across the list: arc out to the left, dot at the landing.
      const bulge = Math.min(36, 14 + Math.abs(b.y - a.y) / 14);
      parts.push(
        `<path d="M ${a.x - 7} ${a.y} C ${a.x - bulge} ${a.y}, ${b.x - bulge} ${b.y}, ${b.x - 7} ${b.y}" fill="none" stroke="${color}" stroke-width="2" opacity="0.6"/>`,
        `<circle cx="${b.x - 7}" cy="${b.y}" r="2.5" fill="${color}"/>`,
      );
    }
  }
  svg.innerHTML = parts.join('');
}

// ---------- Exports ----------

function download(filename, text, mime = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'journey';
}

async function exportJourney(kind) {
  if (!journey) return;
  if (kind === 'json') {
    const data = {
      journey,
      evidenceBoards: await db.getByIndex('evidenceBoards', 'byJourney', journey.id),
      evidenceCaptures: await db.getByIndex('evidenceCaptures', 'byJourney', journey.id),
      nodes: nodes.map(({ embedding, text, thumb, ...rest }) => rest),
      edges,
      exportedAt: new Date().toISOString(),
    };
    download(`${slug(journey.name)}.json`, JSON.stringify(data, null, 2), 'application/json');
  } else if (kind === 'md') {
    download(`${slug(journey.name)}.md`, buildMarkdown(), 'text/markdown');
  } else if (kind === 'canvas') {
    download(`${slug(journey.name)}.canvas`, buildCanvas(), 'application/json');
  }
  toast('Exported.');
}

function buildMarkdown() {
  const lines = [`# ${journey.name}`, ''];
  const started = new Date(journey.createdAt).toLocaleString();
  lines.push(`*Started ${started} · ${nodes.length} pages · ${edges.length} connections*`, '');
  if (isArchived(journey)) lines.push(`*Archived ${new Date(journey.archivedAt).toLocaleString()}*`, '');
  if (journey.closingNote) {
    lines.push('## Closing note', '', journey.closingNote, '');
    if (journey.closingNoteAt) lines.push(`*Recorded ${new Date(journey.closingNoteAt).toLocaleString()}*`, '');
  }

  if (journey.synthesis?.text) {
    lines.push('## Synthesis', '', journey.synthesis.text, '');
  }

  lines.push('## Pages by site', '');
  const groups = new Map();
  for (const n of nodes) {
    const d = baseDomain(n.host);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(n);
  }
  for (const [domain, group] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`### ${domain}`, '');
    for (const n of group) {
      lines.push(`- **[${n.title || n.url}](${n.url})** — ${formatDuration(n.timeSpent)}, ${n.visits.length} visit${n.visits.length === 1 ? '' : 's'}`);
      for (const b of n.summary || []) lines.push(`  - ${b}`);
      if (n.notes) lines.push(`  - 📝 *${n.notes.replace(/\n/g, ' ')}*`);
      for (const h of n.highlights || []) lines.push(`  - > ${h.text.replace(/\n/g, ' ')}`);
    }
    lines.push('');
  }

  const interesting = edges.filter((e) => e.type === 'similar' || e.type === 'manual');
  if (interesting.length) {
    lines.push('## Connections', '');
    const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const e of interesting) {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b) continue;
      const tag = e.type === 'manual' ? 'you' : 'AI';
      lines.push(`- **${a.title || a.host}** ⇄ **${b.title || b.host}**${e.label ? ` — ${e.label}` : ''} *(${tag})*`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function buildCanvas() {
  const scale = 1.6;
  const canvasNodes = nodes.map((n) => {
    const pos = cy?.getElementById(n.id)?.position() || { x: Math.random() * 1000, y: Math.random() * 800 };
    return {
      id: n.id,
      type: 'link',
      url: n.url,
      x: Math.round(pos.x * scale),
      y: Math.round(pos.y * scale),
      width: 300,
      height: 80,
    };
  });
  const ids = new Set(nodes.map((n) => n.id));
  const canvasEdges = edges
    .filter((e) => ids.has(e.from) && ids.has(e.to))
    .map((e) => ({
      id: e.id,
      fromNode: e.from,
      fromSide: 'right',
      toNode: e.to,
      toSide: 'left',
      ...(e.label ? { label: e.label } : {}),
    }));
  return JSON.stringify({ nodes: canvasNodes, edges: canvasEdges }, null, 2);
}

// ---------- Settings ----------

function wireSettings() {
  const modal = $('settings-modal');
  $('s-cancel').onclick = () => modal.close();
  $('s-threshold').oninput = () => { $('s-threshold-val').textContent = $('s-threshold').value; };

  $('s-follow-focus').onchange = () => { $('s-remember-pages-label').hidden = !$('s-follow-focus').checked; };
  chrome.storage.onChanged.addListener((changes, area) => {
    const c = area === 'local' && modal.open && changes[TASK_PAGES_KEY];
    // The running focus is saved here every few seconds too; that isn't shown.
    const shown = (stored) => { const { tasks, pending } = readStore(stored); return JSON.stringify([tasks, pending]); };
    if (c && shown(c.oldValue) !== shown(c.newValue)) renderTaskPages();
  });

  $('s-save').onclick = async () => {
    // Before any await: Firefox only asks for permissions straight from a click.
    const wantsFocus = $('s-follow-focus').checked && canFollowFocus();
    const wantsPages = wantsFocus && $('s-remember-pages').checked;
    if (wantsFocus) {
      await chrome.permissions.request({
        permissions: FOCUS_PERMISSIONS, ...(wantsPages && { data_collection: TASK_PAGES_DATA }),
      }).catch(() => false);
    }
    // One answer covers the whole request, but some of it may have been allowed
    // before: go by what we have now.
    const followFocus = wantsFocus && await chrome.permissions.contains({ permissions: FOCUS_PERMISSIONS });
    const rememberPages = followFocus && wantsPages && await maySendPages();
    await saveSettings({
      followFocus,
      rememberPages,
      ollamaUrl: $('s-url').value.trim().replace(/\/$/, ''),
      chatModel: $('s-chat').value.trim(),
      embedModel: $('s-embed').value.trim(),
      shareLoadedModel: $('s-share-model').checked,
      simThreshold: parseFloat($('s-threshold').value),
      captureText: $('s-capture-text').checked,
      aiPaused: $('s-ai-paused').checked,
      scratchLite: $('s-scratch-lite').checked,
      tabGroupSync: $('s-tab-groups').checked,
      autoReturnMinutes: Math.max(0, parseInt($('s-auto-return').value, 10) || 0),
      blocklist: $('s-blocklist').value.split('\n').map((l) => l.trim()).filter(Boolean),
    });
    modal.close();
    // Settings changes usually mean "the model was wrong" — give failed jobs
    // another shot automatically.
    const res = await send({ type: 'retry-jobs' });
    if (wantsFocus && !followFocus) {
      toast('Settings saved, but Follow MyWorkspaces focus stays off: Firefox needs your OK for what it asked.');
      return;
    }
    if (wantsPages && !rememberPages) {
      toast('Settings saved, but Remember pages stays off: Firefox needs your OK to share site names and titles.');
      return;
    }
    toast(res.retried ? `Settings saved — retrying ${res.retried} failed AI job${res.retried === 1 ? '' : 's'}.` : 'Settings saved.');
  };

  $('s-retry-jobs').onclick = async () => {
    const res = await send({ type: 'retry-jobs' });
    toast(`Retrying ${res.retried} job${res.retried === 1 ? '' : 's'}.`);
  };

  $('s-delete-journey').onclick = async () => {
    if (!journey) return;
    if (!window.confirm(`Delete "${journey.name}" and all its pages, notes, and highlights? This cannot be undone.`)) return;
    await send({ type: 'delete-journey', journeyId: journey.id });
    localStorage.removeItem(askKey(journey.id));
    modal.close();
    location.href = 'journey.html';
  };

  $('s-backup').onclick = async () => {
    try {
      const backup = await exportAll();
      const stamp = backup.exportedAt.slice(0, 10);
      download(`research-trail-backup-${stamp}.json`, JSON.stringify(backup), 'application/json');
      toast(`Backup saved: ${describeBackup(backup)}.`);
    } catch (e) {
      toast(`Backup failed: ${e.message || e}`);
    }
  };

  $('s-restore').onclick = () => $('s-restore-file').click();
  $('s-restore-file').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let backup;
    try {
      backup = JSON.parse(await file.text());
      validate(backup);
    } catch (err) {
      toast(err instanceof SyntaxError ? 'That file isn’t valid JSON.' : err.message);
      return;
    }
    if (!window.confirm(`Replace everything in Research Trail with this backup from ${backup.exportedAt.slice(0, 10)}?\n\n` +
      `It has ${describeBackup(backup)}.\n\nWhat's here now will be overwritten.`)) return;
    try {
      const skipped = await importAll(backup);
      if (skipped.length) window.alert(`Restored. Skipped data this version doesn't know: ${skipped.join(', ')}.`);
      // Restart the worker and every extension page so nothing keeps the
      // pre-restore state in memory.
      chrome.runtime.reload();
    } catch (err) {
      toast(`Restore failed, nothing was changed in the trail data: ${err.message || err}`);
    }
  };
}

// Pages remembered for MyWorkspaces tasks. Shown whenever there are any, also
// with the setting off, so they can always be seen and deleted.
async function renderTaskPages() {
  const box = $('s-task-pages');
  const store = readStore((await chrome.storage.local.get(TASK_PAGES_KEY))[TASK_PAGES_KEY]);
  prune(store, Date.now());
  const wasOpen = !!box.querySelector('details')?.open;
  box.textContent = '';
  const waiting = store.pending.reduce((n, p) => n + p.pages.length, 0);
  box.hidden = !store.tasks.length && !waiting;
  if (box.hidden) return;

  const el = (tag, text, className = '') => Object.assign(document.createElement(tag), { textContent: text, className });
  const remove = (label, title, what) => {
    const button = el('button', label);
    button.type = 'button';
    button.title = title;
    button.onclick = async () => {
      const res = await send({ type: 'task-pages-remove', ...what });
      if (res?.error) toast(`Couldn’t delete: ${res.error}`);
    };
    return button;
  };
  const list = el('details', '');
  list.open = wasOpen;
  const total = store.tasks.reduce((n, t) => n + t.pages.length, 0);
  list.append(el('summary', `Remembered pages (${total})`));
  for (const task of store.tasks.sort((a, b) => b.used - a.used)) {
    const name = task.name || 'Task without a name';
    const head = el('div', '', 'task-pages-head');
    head.append(el('strong', name), remove('Delete all', `Delete all pages remembered for ${name}`, { task: task.task }));
    list.append(head, el('div', `Last used ${new Date(task.used).toLocaleDateString()}`, 'muted small'));
    for (const page of task.pages) {
      const row = el('div', '', 'task-pages-page');
      const text = el('div', '');
      const address = el('span', page.url, 'muted small');
      address.title = page.url;
      text.append(el('span', page.title || hostOf(page.url)), address);
      row.append(text, remove('Delete', `Delete ${page.title || page.url}`, { task: task.task, id: page.id }));
      list.append(row);
    }
  }
  if (waiting) {
    list.append(el('p', `${waiting} more from a recent focus ${waiting === 1 ? 'waits' : 'wait'} for your answer in MyWorkspaces. Without one, they’re deleted after 24 hours.`, 'muted small'));
  }
  const all = remove('Delete all remembered pages…', 'Delete every page listed here', {});
  const go = all.onclick;
  all.onclick = () => { if (window.confirm('Delete all remembered pages? This cannot be undone.')) go(); };
  list.append(all);
  box.append(list);
}

async function openSettings() {
  const s = await getSettings();
  $('s-url').value = s.ollamaUrl;
  $('s-chat').value = s.chatModel;
  $('s-embed').value = s.embedModel;
  $('s-share-model').checked = s.shareLoadedModel !== false;
  $('s-threshold').value = s.simThreshold;
  $('s-threshold-val').textContent = s.simThreshold;
  $('s-capture-text').checked = s.captureText;
  $('s-ai-paused').checked = !!s.aiPaused;
  $('s-scratch-lite').checked = s.scratchLite !== false;
  $('s-tab-groups').checked = !!s.tabGroupSync;
  // No tab groups in this browser (older Firefox): nothing to mirror into.
  $('s-tab-groups').closest('label').hidden = !(chrome.tabs?.group && chrome.tabGroups);
  $('s-follow-focus').closest('label').hidden = !canFollowFocus();
  $('s-follow-focus-note').hidden = canFollowFocus();
  $('s-follow-focus').checked = !!s.followFocus && canFollowFocus()
    && await chrome.permissions.contains({ permissions: FOCUS_PERMISSIONS });
  $('s-remember-pages').checked = $('s-follow-focus').checked && !!s.rememberPages && await maySendPages();
  $('s-remember-pages-label').hidden = !$('s-follow-focus').checked;
  await renderTaskPages();
  $('s-auto-return').value = s.autoReturnMinutes ?? 30;
  $('s-blocklist').value = (s.blocklist || []).join('\n');
  $('settings-modal').showModal();

  const status = $('s-ollama-status');
  status.textContent = 'Checking Ollama…';
  const res = await send({ type: 'ollama-status' });
  if (res.ok) {
    const list = $('model-list');
    list.textContent = '';
    for (const m of res.models) {
      const opt = document.createElement('option');
      opt.value = m;
      list.appendChild(opt);
    }
    // Model names may carry a tag (llama3.1:latest); match on the base name.
    const have = (name) => res.models.some((m) => m === name || m === `${name}:latest`);
    const missing = [s.chatModel, s.embedModel].filter((m) => m && !have(m));
    if (res.models.length && missing.length && res.resolved) {
      status.textContent =
        `Connected ✓ — ${missing.join(' and ')} not installed, so using ` +
        `${res.resolved.chat} for chat and ${res.resolved.embed} for embeddings. ` +
        (res.resolved.chat === res.resolved.embed
          ? 'Connections are found by the chat model reading page summaries; an embedding model (ollama pull nomic-embed-text) makes that faster and scales past ~60 pages.'
          : '');
    } else {
      status.textContent = `Connected ✓ ${res.models.length ? '· installed: ' + res.models.join(', ') : ''}`;
    }
  } else {
    status.textContent =
      `Not reachable. If Ollama is running, allow extension access: launchctl setenv OLLAMA_ORIGINS "chrome-extension://*,moz-extension://*" — then restart Ollama.`;
  }
}

// ---------- Toast ----------

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

init();

// ---------- Starred pages ----------
// The pages you starred while reading, newest star first, one click away.
function renderStarred() {
  const btn = $('starred-btn'), menu = $('starred-menu');
  if (!btn || !menu) return;
  const starred = allNodes.filter((n) => n.starred).sort((a, b) => (b.starredAt || 0) - (a.starredAt || 0));
  btn.hidden = !starred.length;
  btn.textContent = `★ Starred ${starred.length}`;
  menu.textContent = '';
  for (const n of starred) {
    const item = document.createElement('button');
    item.className = 'search-item';
    const img = document.createElement('img');
    img.src = faviconUrl(n.url, 16, n.favIconUrl);
    img.alt = '';
    const main = document.createElement('div');
    main.className = 's-main';
    const title = document.createElement('div');
    title.className = 's-title';
    title.textContent = n.hook || n.title || n.host;
    const sub = document.createElement('div');
    sub.className = 's-sub';
    sub.textContent = n.hook && n.title ? `${n.title} · ${n.host}` : n.host;
    main.append(title, sub);
    item.append(img, main);
    item.onclick = () => {
      menu.hidden = true;
      openSearchResult({ id: n.id, journeyId: n.journeyId, topicId: n.topicId });
    };
    menu.appendChild(item);
  }
}
document.addEventListener('click', (e) => {
  const menu = $('starred-menu');
  if (!menu) return;
  if (e.target.closest('#starred-btn')) { menu.hidden = !menu.hidden; return; }
  if (!e.target.closest('#starred-menu')) menu.hidden = true;
});
