# 🧭 Research Trail

> **What this is:** a personal tool, built to scratch my own itch (in my case: untangling Austrian residence-permit paperwork across dozens of government pages). It's shared here as working code, not a polished product — there's no store listing, no telemetry, no roadmap. It runs entirely on your machine.

A Chrome extension that replaces tab anxiety with a map. As you browse, it builds a live graph of every page and how they connect — clicked links, new-tab branches, same-site clusters, and (via a local Ollama model) semantic similarity. The **side panel** always shows where you are in that web: your current page ringed, open tabs lit, closed pages dimmed but never lost — click any node to jump to its tab or resurrect it. Closing a tab is *parking*, not losing: the page stays on the map with its summary, your notes, and its connections.

You're always in a **workspace** (like a tab group that remembers everything); switch or create them from the toolbar popup. Add notes and highlights as you go, ask the workspace questions and get answers that cite the pages they came from, then export the whole thing as a Markdown report.

Everything stays on your machine: page text lives in the browser's IndexedDB, and all AI runs against your local Ollama instance (with one opt-in exception, noted under Privacy).

## Screenshots

| Side panel — "you are here" | Full map — clusters, drawer, timeline |
|---|---|
| ![Side panel](docs/panel.png) | ![Journey map](docs/map.png) |

![Amtshelfer translating an Austrian government page](docs/amtshelfer.png)

## Install

### Chrome

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and select the `extension/` folder

### Firefox

The same `extension/` folder runs in Firefox (140 or later). Firefox's release builds only keep add-ons that Mozilla has signed, so a permanent install goes through a free, private ("unlisted") signature: the add-on isn't published on addons.mozilla.org, you just get a signed `.xpi` back.

1. **Build and sign.** You need Node (for `npx`) and addons.mozilla.org API credentials: sign in at [addons.mozilla.org](https://addons.mozilla.org), then open [Manage API Keys](https://addons.mozilla.org/developers/addon/api/key/) and generate a key (a JWT issuer like `user:12345:678` and a secret). Then:
   ```sh
   # once, on a Mac: save them in the Keychain (each command asks for the value)
   security add-generic-password -U -s research-trail-amo -a key -w     # the JWT issuer
   security add-generic-password -U -s research-trail-amo -a secret -w  # the JWT secret
   scripts/build-firefox.sh sign
   ```
   The script reads them from the Keychain each time. Elsewhere, `export WEB_EXT_API_KEY='user:…'` and `WEB_EXT_API_SECRET='…'` instead; exported values win over the Keychain.
   The script lints `extension/` with Mozilla's `web-ext`, uploads it for signing and saves the signed `.xpi` in `dist/firefox/` (gitignored). Signing usually takes a minute or two. Each upload needs a new `version` in `extension/manifest.json`; Mozilla won't sign the same version twice.

   `scripts/build-firefox.sh` on its own lints and builds an *unsigned* `.xpi` (good for checking the package), and `scripts/build-firefox.sh lint` only lints. The lint warnings about `innerHTML` and the bundled Cytoscape are expected; only errors stop the build.
2. **Install.** In Firefox open `about:addons`, click the gear ⚙ → **Install Add-on From File…**, and pick the signed `.xpi`. Later versions install the same way over the top and keep your data.
3. **Allow access to all websites (once).** Research Trail has to read the pages you visit. Firefox asks for this permission when you install; allow it. If you skipped it, or nothing gets recorded, turn it on in `about:addons` → Research Trail → **Permissions** → **Access your data for all websites**. Firefox remembers it across updates.
4. **Ollama.** Make sure `OLLAMA_ORIGINS` includes `moz-extension://*` (see [Ollama setup](#ollama-setup-optional-but-recommended)); the popup says *Ollama ready* once it's connected.
5. **The side panel** is Firefox's sidebar: open it from **View → Sidebar → Research Trail** or the sidebar button.

To try changes without signing, open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** and pick `extension/manifest.json`. A temporary add-on, and everything it recorded, is gone when Firefox quits.

**Following a MyWorkspaces focus (optional, Firefox only).** If you use MyWorkspaces, a Mac focus app, a journey page's settings (⚙) → **Follow MyWorkspaces focus** hides the tabs a running focus doesn't allow and brings them back when it ends. It's off by default. Switching it on asks for two permissions: *Exchange messages with programs other than Firefox* and *Hide and show browser tabs*. Chrome has no way to hide tabs, so the setting isn't offered there (Chrome may list `tabHide` as an unknown permission; it's harmless).

- Hidden tabs stay open. They're under Firefox's *List all tabs* button (⌄) → *Hidden tabs*; picking one shows it until you leave it.
- The tab you're on, pinned tabs, tabs sharing your screen, camera or microphone, and private windows are never hidden. Tabs playing sound are muted while hidden.
- If you start a focus on a page it doesn't allow, you're moved to your most recent allowed tab, or to a new tab page showing your intention. Firefox closes a window along with its last visible tab, hidden ones included, so a window down to one tab also gets that page, pinned, and a window with nothing else left gets a pinned blank tab. They go away after the focus.
- Everything hidden comes back when the focus ends or breaks, MyWorkspaces quits, you switch the setting off, or Firefox restarts. If you close a window during a focus, the tabs hidden in it open again afterwards.
- The first time, Firefox tells you an extension is hiding tabs. Choose **Keep Tabs Hidden**: the other button turns off all of Research Trail.

**Remembering a task's pages (optional, Firefox only).** With *Follow MyWorkspaces focus* on, the same settings offer **Remember pages for MyWorkspaces tasks**, off by default. When a focus on a task ends, MyWorkspaces lists the pages you looked at and you pick which to keep. Next time you start that task, the ones you tick there open again. Switching it on asks for Firefox's data consent (*browsing activity* for site names, *website content* for titles). If you refuse, nothing is noted or sent, and following a focus still works if you'd already allowed that.

- They open once per focus, in the background, and load when you pick them. A page that's already open, or that the focus doesn't allow, is skipped.
- **Remembered pages** in the settings lists what's kept, by task, with buttons to delete one page, a task's pages or everything.
- What's kept, and for how long, is under [Privacy guardrails](#privacy-guardrails).

**Moving your research across.** Chrome and Firefox keep separate data. In Chrome, open a journey page's settings (⚙) → **Back up everything…**, which saves `research-trail-backup-<date>.json`. In Firefox, open the same settings → **Restore from backup…** and pick that file. Restoring *replaces* everything already in Firefox's Research Trail, so do it right after installing.

## Ollama setup (optional but recommended)

The extension works without Ollama — you still get the graph, timeline, notes, and highlights. With Ollama you also get per-page bullet summaries, topic tags, AI-discovered connections between pages on different sites, one-click journey synthesis, and the **Ask** tab (a conversation with everything the workspace has collected).

1. Install [Ollama](https://ollama.com). Any chat model you already have works — the extension auto-picks an installed model for summaries, synthesis, *and* connection-finding (the chat model reads page summaries in one batch call and proposes related pairs). Optionally add a dedicated embedding model, which makes connection-finding cheaper and scales past ~60 pages per journey:
   ```sh
   ollama pull nomic-embed-text  # optional: embedding model for similarity at scale
   ```
   With it installed, similarity switches to embeddings automatically (cosine pre-filter, then the chat model labels each connection).
2. Allow the extension to talk to Ollama. Ollama rejects requests from unknown origins. Chrome's extension pages come from `chrome-extension://…` and Firefox's from `moz-extension://…`, so allow both (it does no harm if you only use one browser). On macOS run:
   ```sh
   launchctl setenv OLLAMA_ORIGINS "chrome-extension://*,moz-extension://*"
   ```
   then quit and restart the Ollama app. (If you run `ollama serve` manually instead: `OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" ollama serve`.)

   `launchctl setenv` doesn't survive a reboot, and the Ollama app starts at login before anything can set it, so the error comes back after a restart. To make it stick, start Ollama from your own LaunchAgent instead of its login item: a plist in `~/Library/LaunchAgents/` that runs `/Applications/Ollama.app/Contents/MacOS/Ollama hidden` with `OLLAMA_ORIGINS` set to the same value under `EnvironmentVariables` (and `RunAtLoad` true). If you already have one that lists only `chrome-extension://*`, add `,moz-extension://*` to it, then log out and back in.
3. Check the bottom of the extension popup — it says *Ollama ready* when connected. Models and the similarity threshold are configurable in the journey page settings (⚙).

If Ollama is offline, AI jobs queue up and run automatically when it comes back.

## How to use it

1. **Just browse.** Capture is always on (pause anytime from the popup or panel — the badge shows `❚❚` while paused). Every page is captured with its readable text, and the extension records *how* you got there: clicked link, opened-in-new-tab branch, or fresh entry point.
2. **Open the side panel** (*Side panel* in the popup, or Alt+R) — the live "you are here" view. Your current page is ringed in green, pages with open tabs are lit, everything else is parked (dimmed). Click a node to switch to its tab or reopen it; **⏏ Park other tabs** closes everything except where you are, safely.
   The panel's header shows the workspace you're recording into (click to switch), pause, and a ⋯ menu (full map, Ask this workspace, Park other tabs, Glossary, Translation settings). Under the map, a dock has two tabs: **This page** (Star, *Save selection* — highlight text first, same as right-click → Save passage — Screenshot, a jot box, translate, and Ask this page) and **Board** (pick a board, open it, walk through its reading order).
3. **Workspaces**: the top of the popup shows the workspace you're recording into; click it to switch or create one — each is its own map ("apartment hunt", "Scratch", …). The pause button sits right beside it.
4. **Star pages that matter**: press **Ctrl+Shift+S** (Control, also on a Mac), use *☆ Star* in the popup, or right-click → *Star / unstar this page*. A small confirmation (with Undo) shows on the page and the toolbar icon shows ★ while you're on it. Starred pages get a gold ring on the trail map, a *★ Starred* list in the trail's top bar, a star in the page drawer and timeline, and come first in the evidence inbox's *From your trail* tab. Starring a page that isn't on the trail yet adds it.
5. **Tab groups decide**: a tab inside a workspace's tab group records into that workspace, and switching to it makes that workspace current, whatever the popup showed before. Pages opened from it stay in its group, and trails never connect pages across workspaces.
4. **Save passages**: select text on any page → right-click → *Save passage as evidence*. It shows on the page in your trail and lands in your evidence inbox, without leaving the page.
5. **Open the full map** (*Trail* in the popup) for the deep view — notes, timeline, AI synthesis, exports:
   - Nodes are pages, sized by reading time and revisits; pages on the same domain cluster into dashed boxes.
   - Solid gray arrows = clicked links; blue = opened in a new tab; purple dashed = AI-found similarity (with a label explaining the connection); orange = connections you drew yourself.
   - Click a node for the drawer: summary bullets, tags, your notes, highlights, and all its connections.
   - The **Ask** tab is a conversation with the whole workspace: every page, its summary and tags, your notes, your highlights, and how the pages link. Ask *"which link has the document list for the self-insurance application?"* and you get a short answer with **numbered citations** — click one and that page's drawer opens beside the answer, with ↗ to jump to its tab. Threads are per workspace and survive a reload; **Clear** starts over. (The side panel's **Ask** button opens the same tab.)
   - **✨ Synthesize** asks Ollama for a journey-level overview: what you're researching, key threads, tensions between sources, and gaps.
   - **🔗 Find connections** runs the embedding similarity pass across everything captured so far.
   - The **Timeline** tab shows the same trail chronologically, with branch points marked.
6. **Export** as a Markdown report, JSON, or an Obsidian Canvas file (preserves the graph layout).
7. The extension also replaces the **new tab page** with a minimal "scope this tangent" prompt — every research detour starts with a new tab, so that's where it asks (once, gently) which workspace you're in.

## Putting research away

In a named workspace's full trail, choose **Archive…** when you want it off your desk. You can leave an optional closing note: what you concluded, the evidence that mattered, what remains uncertain, and what would make you revisit it. No completion checklist is required.

Archiving keeps the workspace's pages, graph, notes, evidence boards and captured passages together. It removes the workspace from everyday recording choices; if it was current, new browsing goes to Scratch, preserving your pause setting. Existing tabs stay open. Browsing those source tabs or opening archived research does not resume collection into the archive.

Choose **Archived research** in the popup or **Archived** on the full trail to find workspaces by name and closing note. Archived pages also stay in the full trail's global search. Opening an archive shows its dated closing note above the map. **Resume research** explicitly makes it the recording workspace again and keeps the closing note and its original date. Existing boards and notes can still be edited deliberately; new boards and evidence require resuming. Archiving does not certify that a conclusion or source is still current.

Archiving and backing up serve different purposes. **Settings → Back up everything…** saves a restorable copy of all workspaces, including archives, boards and settings.

## Amtshelfer (the itch that got scratched)

The reason this tool exists: reading Austrian government sites in bureaucratic German. **Amtshelfer** ("office helper") is a module that activates only on German-language pages and adds a hover toolbar to each text block:

- **Translate** — swaps German↔English in place, preserving the page's markup, using Chrome's on-device Translator API (or Ollama). Translations are cached per paragraph by text hash, so they survive revisits.
- **Explain** — plain-language explanation of what a clause actually means for you, using Ollama (or, opt-in, Gemini — see Privacy). Because it lives inside Research Trail, "explain this" knows your current workspace's goal and the pages you've already read on this trail.
- **Glossary & ask-the-page** — collect recurring bureaucratic terms, or chat with the current page from the side panel.
- **Hide translations** — saved translations re-apply automatically on revisit, which can trip up script-heavy pages. *Show German* in the popup or the side panel puts the page back to German and stops re-applying them there, while keeping the hover toolbar; the cache is kept, so *Show translations* is instant. If the page's own scripts are still confused, *Reload page* gives them a clean start — the setting sticks. *Amtshelfer: off* switches the whole module off for the page instead.

It's wired into the trail rather than standalone on purpose: the workspace name *is* the goal, and the journey *is* the context.

## Evidence boards

A workspace can hold one or more **evidence boards**: an argument that answers one question, where every step is pinned to the exact words of a source. Facts (your situation) lead to claims (what the rules say), each backed by evidence (a quoted passage with a link that opens the page highlighted at it, optionally a cropped screenshot), toward a conclusion and any open questions. Contradicting evidence stays on the board as a *challenge*.

- **Jot**: the **Outline** tab is the quickest way in. Type thoughts one per line without deciding what they are yet, then shape them: *Tab* puts a line under the one above as a reason for it, *Shift+Tab* moves it back out, and dragging a line's handle puts it under any other line. A leading `?` makes a question, `>` a quote, `!` a conclusion, `-` a fact about you, and `~` marks something that pushes back on the line above. A thought that something is filed under becomes a claim. The outline and the spatial board are two views of the same cards: cards you haven't placed by hand arrange themselves in columns (reasons to the left of what they support), and dragging a card on the board keeps it where you put it. The side panel has a jot box too; thoughts saved there wait in the board's outline, with the page you were reading as context.
- **Connections read as sentences**: every connection is stored in reading order and labeled with the word you would say between two cards: *because*, *so*, *and*, *but*, *which raises the question*, *answer*, or *one objection*. On the board, read any arrow as "[from] word [to]"; click the word to change it. In the outline, start a line with one of those words (or *ergo* / *therefore*, stored as *so*) to connect it to the line above. *Because*, questions, answers and objections are indented as details of the line above; *so* / *and* / *but* continue the story and flow straight down, so a chain of reasoning stays flat and the board draws it top to bottom in the same order. A card reached from two places appears once in the outline, with an "also" link joined to it in the left margin. Conclusions can nest: interim conclusions feed the one that answers the question.
- **Paste your notes**: pasting an indented or bulleted list into the outline keeps its structure, recognises leading *because* / *and* / *but* / *so* / *ergo* / *answer*, and makes lines ending in "?" questions.
- **On the board**: click selects; ✎ Edit or double-click opens the editor; the trash button, *Delete card* in the editor, or the Delete key removes cards, with *Undo* right in the confirmation. In the evidence editor the source link is clickable, with ✎ Edit to change it. Drag a card's → handle onto another card to connect them. Drag the divider beside the side panel to resize it (double-click collapses it).
- **Groups**: select cards (Shift-click or drag a box) and press ⌘G, or use *New group* in the side panel, then name the group. Groups nest to any depth: groups a selection fully covers go inside the new group, so grouping groups builds a board within the board. Drag a group's label onto another group to put it inside (the target lights up and says so); ⇱ takes it back out. Each group has one home, but a card can be in several groups, so overlapping arguments show as overlapping outlines. Drag cards onto a group to add them. Drag a label to move everything in the group; click it to select its cards (Shift-click adds another group's).
- **Questions at every level**: a group's name is its question and its face is its answer, so a board inside the board is just the level you're focused on. Focus on a group and the heading becomes that group's question and answer (with *Part of: …* above it), the breadcrumbs become a trail of questions, the Outline shows just that group's lines (*↑ Step out* returns), Walk through covers just its steps, and anything you add joins it. The board's own question is always the furthest-out level: *Board ▾ › Wrap in a bigger question* turns everything so far into a group under a new base question, and a group that holds every card offers *Make it the base question*, which turns the old base question into a group around its answer and everything that leads to it.
- **Folding makes room**: where cards are saved always describes the board with every group open. Collapsing a top-level group gives back the space it no longer needs: what sits to its right (in its rows) slides left, what sits below it (in its columns) slides up. Opening it reverses that exactly and nudges any card that has wandered into its outline back out. Anything that would land on something else stays put, and moves slide briefly so you can see them. Groups inside groups just shrink their parent's outline.
- **Tidy groups** (*Board ▾*): moves cards that sit inside a group's outline without belonging to it just outside it, the shortest way (undo brings them back).
- **Reading at any level**: ▾ collapses a group into its *face*, the card it argues for: by default the conclusion (or claim) inside it that nothing else inside leads to; ☆ next to a group in the side panel picks a different one. The collapsed card sits where the face was, and connections to anything inside attach to it. ⤢ focuses on a group: everything else fades, the view fits it, and breadcrumbs (*Whole board › Outer › This group*) replace the legend; Esc steps out one level. Below 100% zoom, card text keeps about the size it has when you'd zoom in to read it (headlines ~16px on screen, the rest ~14px, clipped to a few lines) down to about 30%; further out it shrinks with the board and the group labels carry the reading. Each card shows its type as a colored label with a swatch (a colored left edge when zoomed far out).
- **Layout**: navigation (trail, argument picker, help, evidence inbox, and a *Board ▾* menu for new/open/save/export and editing the base question) sits in one row, and the board's tools, View/Author and Walk through in another; on a narrow window the tools shrink to icons with tooltips. Drag the divider under the heading (or double-click it) to fold the heading away.
- **Side panel**: opens by itself when you select a card, cards or a group, and steps aside when you clear the selection (Esc). ◧ keeps it open, with the walkthrough steps and board summary.
- **Selecting groups**: click a group's label or a collapsed group's card to select the group (its details open in the side panel); Shift-click adds more groups or cards, and a box drag picks up collapsed groups too. ⌘G then groups everything selected, with the selected groups going inside the new one.
- **Desk** (*⛶ Desk* in the tool row, or **F**): the board full screen with nothing else around it, for thinking with the cards in front of you. Positions are sacred there: the automatic layout never rearranges anything, collapsing a group piles its cards in place with the face card on top, and the card you moved last lies on top of the others (remembered with the board). Each kind of card is its own kind of paper: claims are index cards, facts plain slips, thoughts notepaper, questions dashed outlines, conclusions pinned, and evidence clippings. A small control (question, add, zoom, fit, leave) fades in when you move toward the bottom; **Esc** or **F** leaves.
- **Notes in markdown**: every card keeps its one-line point and can carry notes underneath, in markdown (headings, **bold**, *italic*, lists, checkboxes, quotes, `code`, links, tables). The card shows the start of its notes; **double-click** a card (or *Read all*) to open it as a document over the board, with *Write* (markup gently colored as you type; ⌘B, ⌘I, ⌘K for a link, ⌘E to flip to *Read*) and *Read* views. Changes save as you go. In the Outline, ¶ opens a line's notes; the side panel, walkthrough and exported reader render them. Evidence cards keep their own editor (✎ Edit).
- **Resize cards**: drag a card's bottom-right corner to make it wider or narrower (its text sets the height); double-click the corner to go back to the standard width.
- **Double-click to add**: double-click empty board space and pick what to add (Thought, Fact, Claim, Conclusion, Open question, Evidence; or press its letter). The card lands where you clicked; inside a group's outline, or while focused on a group, it joins that group.
- **Open canvas**: the spatial board has no scrollbars. Pan with Space+drag or two-finger scroll; you can always go half a screen past the outermost card in any direction, so any group of cards can sit in the middle of the view. ⌘-scroll (Ctrl-scroll elsewhere) or a trackpad pinch zooms smoothly around the pointer; *Fit* frames every card.
- **Evidence folds away**: on the spatial board, evidence tucks under the card it backs up, so the board reads as the line of reasoning. *▸ Show N sources* on a card opens just its evidence; *Show all evidence* in the footer opens everything. Evidence you just attached, or pick from Sources, opens where it lives; evidence attached to nothing stays visible. The outline and walkthrough always show everything.
- **Evidence inbox panel**: drag a captured passage or jotted thought onto a card or outline line to back it up, or onto empty board space to place it. *Archive* hides something you saved by accident (restore or delete it from *Archived*); cards already on a board keep their own copy either way.
- **From your trail**: the inbox's second tab searches the pages you already visited in this workspace (titles, addresses and the page text saved when you visited). Drag a page onto the board as a source card, or *Pick a passage* to read its saved text and save the exact words without going back to the page. Passages picked this way are marked as coming from saved text, since the live page may have changed.
- **Picking up where you left off**: the board's URL keeps your whole view, boards closed by an extension reload reopen, and the popup's *Resume* button (or Alt+Shift+R) returns to your last board in any workspace.
- **Collect**: select text → right-click → *Save passage as evidence*, or *Save screenshot as evidence*. You stay on the page; a small confirmation shows where it went (the workspace of the board you last had open), with *Attach…* (pick the line on your board it backs up, or objects to, without opening the board), *Open board* and, if you were browsing in another workspace, *Move to …*. Saving from a paragraph Amtshelfer translated saves the original German paragraph as the quote (so the passage link lands on the real source) and keeps your English selection as its translation. For screenshots you drag a box around what to save (a click takes the whole visible page, Esc cancels); the card keeps the crop and the full view as context. The side panel offers the same attach step after capturing from it. Captures land in the board's **Evidence inbox**.
- **Author**: place evidence, write claims, connect cards, and choose the walkthrough order.
- **Present**: *▶ Walk through* steps through the argument; *Export brief* gives Markdown, print, or a standalone interactive `.html` reader.
- **Learn it**: *? How this works* explains the cards and lines; *Take the guided tour* adds a worked example board whose walkthrough explains each concept.
- **Draft with local AI** (optional, Author mode): a local Ollama model proposes claims, open questions, connections and a walkthrough order, and can place inbox passages word for word. It cannot write quotations or add facts about you. Nothing changes until you tick and approve the proposals, and one Undo removes the batch. Works with small models that support tool calling (tested with `gemma4:e4b`), which are reliable for narrow tasks like *Sort my inbox* and weaker at building a whole argument.

## Privacy guardrails

- Capture is always on by design (it's a tab surface), but pausing is one click from the popup or panel and the toolbar badge shows `❚❚` the whole time you're paused.
- Incognito tabs are never captured.
- **Follow MyWorkspaces focus** (Firefox, off by default) only listens, unless you also switch on the setting below. MyWorkspaces sends the focus's intention, end time, task ID and site rules through a helper on your Mac. Research Trail can't start or end a focus or allow a site. With only this setting on it sends nothing back, and no tab titles or addresses leave Firefox. While tabs are hidden their addresses are kept in the extension's local storage, so they can be found again after a restart; addresses of hidden tabs that were closed are dropped after 30 days. They're left out of backups.
- **Remember pages for MyWorkspaces tasks** (Firefox, its own setting, off by default) does send something, to MyWorkspaces on the same Mac and nowhere else: when a focus on a task ends (or pauses for a break), the site name and title of up to 50 pages you had in front for at least 2 seconds, each with a random ID. Titles can be private (a mail subject, a medical search), so think about that before switching it on.
  - *Never noted:* private windows, sites on the blocklist, pages the focus doesn't allow, and anything when the focus has no task.
  - *Addresses stay in Research Trail*, in the extension's local storage. The user name, password and `#` part are always removed, and everything after `?` too if any parameter name contains token, code, session, auth, key, sig, password, secret or ticket. A secret in the path itself isn't recognised.
  - *How long:* pages you didn't choose to keep go when you answer in MyWorkspaces, or after 24 hours. Pages you keep stay until you delete them, the task is deleted in MyWorkspaces, or the task goes unused for 90 days. They're stored with the task's intention, so the list in settings makes sense. Which focuses already had their pages opened is noted for 48 hours, without addresses.
  - Switching it off, or withdrawing the consent in Firefox's add-on settings, deletes everything still waiting for an answer; pages you kept stay listed in settings until you delete them.
  - They're left out of backups, and remembering a page doesn't add it to a workspace. When a reopened page loads, it's captured like any page you visit.
- A domain blocklist (editable in settings) excludes mail, messaging, and login pages by default.
- Page text storage can be turned off entirely in settings (you lose summaries/similarity).
- The Amtshelfer content script is injected into all pages (that's how the hover toolbar can exist), but it detects the page language locally and goes inert on non-German pages; it stores paragraph state in IndexedDB, keyed by a hash of the text.
- **Network:** by default, the only requests are to your own local Ollama instance; favicons come from Chrome's local favicon cache. The one exception is opt-in: if you set an API key and switch Amtshelfer's Explain backend to Gemini, the selected paragraph (plus your workspace goal and page summaries, if page context is enabled) is sent to Google's API. Leave the backend on Ollama and nothing ever leaves your machine.
- **Ask** talks only to your local Ollama (there's no cloud path for it), but note what it sends: to answer, the model is given the workspace's page summaries, your notes and your saved highlights. Ask transcripts live in the journey page's `localStorage` and are deleted with the workspace.
- **History permission:** used solely to immediately remove local NoteBoard handoff addresses (`http://trail.localhost/open?...`) from browser history so Firefox/Brave Sync never propagates them; Research Trail never reads your browsing history.
- Delete any page, connection, or whole journey from the UI.

## Architecture

```
extension/
  manifest.json          MV3 manifest
  background.js          service worker: navigation tracking, graph building,
                         time accounting, Ollama job queue
  capture.js             injected on capture: Readability text extraction
  lib/
    db.js                IndexedDB wrapper (journeys / nodes / edges / jobs)
    ollama.js            Ollama client (batch + streaming) + prompt builders
    ask.js               "Ask this workspace": ranks pages against the question
                         and packs the trail into one grounded prompt
    util.js              URL canonicalization, domain grouping, settings
    handoff.js           NoteBoard handoff URL parsing and validation
    focus-rules.js       MyWorkspaces focus: messages, and which tabs they allow
    task-pages.js        pages remembered for a MyWorkspaces task: what is kept,
                         sent and dropped
  focus-tabs.js          hides tabs during a MyWorkspaces focus (Firefox)
  task-pages.js          notes a task's pages and reopens them (Firefox)
  popup/                 workspace switcher, pause, quick actions
  panel/                 side panel: live "you are here" mini-map
  newtab/                new tab override: scope-your-tangent prompt
  journey/               the map: Cytoscape graph, timeline, drawer, settings
  amtshelfer/            DE→EN translate/explain module (content script +
                         background half, streaming over a dedicated port)
  vendor/                cytoscape (+ fcose layout), Readability.js
                         (vendored, no build step; licenses in file headers)
```

There is no build step — edit a file, hit reload on `chrome://extensions`, done.

### How edges are detected

| Edge | Signal |
|---|---|
| navigated | `webNavigation.onCommitted` with a `link`/`form_submit`/redirect transition in the same tab (SPA route changes via `onHistoryStateUpdated` too) |
| branched | `webNavigation.onCreatedNavigationTarget` — a link opened into a new tab, traced back to the source page |
| same-domain cluster | registrable domain (approx. eTLD+1) grouping, drawn as compound nodes rather than edges |
| similar | cosine similarity of Ollama embeddings ≥ threshold, across different domains only; a chat-model call labels *why* they're related |
| manual | you, via *Connect to…* in the node drawer |

URLs are canonicalized before deduping: hash fragments and tracking params (`utm_*`, `fbclid`, `gclid`, …) are stripped, so revisits merge into one node with a visit history.

**Search URLs collapse to their query.** On Google, Bing, DuckDuckGo, Brave, Ecosia, Startpage and YouTube search, only the query survives — plus `udm`/`tbm`, which pick the surface it was asked on (`udm=50` is Google's AI Mode). Everything else is session noise: an AI Mode chat rewrites `mstk`, `aioh`, `cs` and friends on *every turn*, which would otherwise scatter one conversation across thirty near-identical pages. Different queries still make different pages; one conversation is one page. Because that page keeps growing, it gets re-read as the chat goes on, and re-summarized once it has half again as much text as when it was last read. When the rules change, a one-time pass merges the pages already on your map — visits, reading time, notes, highlights, tags and connections all move onto the survivor.

### How Ask builds its context

A workspace can hold a hundred pages, and a local model can't read them all, so the prompt comes in two tiers (and asks Ollama for a 16k context window, since a silently truncated prompt would drop exactly the material the answer is grounded in). The **index** lists every page once — number, title, site, its one-line handle, your notes and highlights — plus how the pages connect, so the model can see and point at the whole trail. The **detail** block then takes the handful of pages most likely to hold the answer and gives them in full: all summary bullets, notes, highlights, and a slice of the page text. Relevance is keyword-ranked against your question (your own words — hooks, notes, highlights — weigh most), and if the workspace has embeddings from *Find connections*, semantic similarity is blended in, which is what catches the German page you asked about in English. The detail block is rebuilt for every question, so a follow-up about a different corner of the research pulls in different pages; the index rides along on the first turn only.

## License

MIT — see [LICENSE](LICENSE). Vendored libraries keep their own licenses (Readability.js: Apache-2.0; Cytoscape.js and the fCoSE layout: MIT).

### Evidence integration: storage and verification

After updating the unpacked extension, reload it in `chrome://extensions` and reopen its popup/side panel. If an older Research Trail tab blocks the database upgrade, close that tab and reopen the workspace. Existing journeys, pages, notes and highlights are retained.

Evidence boards and captured passages use separate IndexedDB stores. Removing or revisiting a page does not change evidence already attached to a board. Removing an entire workspace removes its boards and captures too. Multiple arguments can share the same captured passage, with independent card positions, annotations and reading orders. A stale editing tab is prevented from overwriting a newer board revision; export its board file before reloading to reconcile changes.

Legacy highlights and translated-page selections remain usable evidence, but are labeled as unverified original wording. Their source links open the page without claiming to highlight an original-language quotation. Paste verified original wording into the exact-passage field when you have checked it. Capture dates are retained separately from the author-supplied date checked.

Editable board files retain original screenshots. Standalone readers embed visible screenshot crops and annotations, while omitting the original uncropped image and internal capture identifiers. Reader HTML contains its runtime and theme and requires no extension; following external source links still requires the web. Passage links depend on browser support and unchanged source text.

Developer checks (no AI requests):

```sh
node tests/evidence-export.mjs
node tests/workspace-archive.cjs
node tests/focus-rules.mjs
node tests/focus-tabs.mjs
node tests/task-pages.mjs
node tests/task-pages-flow.mjs
node --check extension/evidence/app.js
python3 -m http.server 4186 --bind 127.0.0.1
```

Use a dedicated test origin and open `http://127.0.0.1:4186/tests/evidence.html`. It checks database migration, save conflicts, snapshot retention, legacy/translated evidence, text-selection anchors, and capture rejection paths. Screenshot/browser API rejection cases use controlled Chrome API stubs; the real IndexedDB and DOM selection APIs are exercised. The export check creates an ignored `tests/evidence-reader.generated.html` for browser inspection. These checks do not reload or modify your installed extension.
