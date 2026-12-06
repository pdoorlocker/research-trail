// Opens the Research Trail side panel in Chrome (chrome.sidePanel) or the
// sidebar in Firefox (sidebarAction), which shows the same panel/panel.html.
//
// Firefox only opens the sidebar from a user gesture, and the gesture is lost
// at the first `await`. So call this before awaiting anything in a click or
// command handler: the Firefox branch runs synchronously, and an async
// function runs up to its first `await` before returning.
//
// `getWindow` finds the window for Chrome's panel (default: the window this
// page belongs to; the background passes chrome.windows.getLastFocused).
export async function openSidePanel(getWindow = () => chrome.windows.getCurrent()) {
  const sidebar = globalThis.browser?.sidebarAction || chrome.sidebarAction;
  if (!chrome.sidePanel?.open) {
    if (sidebar?.open) await sidebar.open();
    return;
  }
  const win = await getWindow();
  await chrome.sidePanel.open({ windowId: win.id });
}
