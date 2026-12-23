// Shared by the background, the settings dialog, backups and the new tab page:
// the "Follow MyWorkspaces focus" settings and where their state lives.

// Asked for only when the setting is switched on.
export const FOCUS_PERMISSIONS = ['nativeMessaging', 'tabHide'];
// Firefox's data consent for remembering pages: MyWorkspaces is outside the
// browser, and gets site names (browsingActivity) and titles (websiteContent).
export const TASK_PAGES_DATA = ['browsingActivity', 'websiteContent'];
// storage.local: tabs we hid (see focus-tabs.js). About this browser's open
// tabs, so it's never part of a backup.
export const FOCUS_JOURNAL_KEY = 'focusTabs';
// storage.local: pages remembered for MyWorkspaces tasks (see lib/task-pages.js).
// MyWorkspaces on this Mac knows them by id, so they're never part of a backup.
export const TASK_PAGES_KEY = 'taskPages';
// storage.session: the running focus, for the new tab page. Never on disk.
export const FOCUS_STATE_KEY = 'focusState';

export async function maySendPages(api = globalThis.chrome) {
  const { data_collection: allowed = [] } = await api.permissions.getAll();
  return TASK_PAGES_DATA.every((type) => allowed.includes(type));
}

// Only Firefox lets an extension hide tabs. tabs.hide itself can't be tested
// for: it doesn't exist until the permission is granted.
export function canFollowFocus(api = globalThis.chrome) {
  return typeof api?.runtime?.getBrowserInfo === 'function';
}
