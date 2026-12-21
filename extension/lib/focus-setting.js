// Shared by the background, the settings dialog, backups and the new tab page:
// the "Follow MyWorkspaces focus" setting and where its state lives.

// Asked for only when the setting is switched on.
export const FOCUS_PERMISSIONS = ['nativeMessaging', 'tabHide'];
// storage.local: tabs we hid (see focus-tabs.js). About this browser's open
// tabs, so it's never part of a backup.
export const FOCUS_JOURNAL_KEY = 'focusTabs';
// storage.session: the running focus, for the new tab page. Never on disk.
export const FOCUS_STATE_KEY = 'focusState';

// Only Firefox lets an extension hide tabs. tabs.hide itself can't be tested
// for: it doesn't exist until the permission is granted.
export function canFollowFocus(api = globalThis.chrome) {
  return typeof api?.runtime?.getBrowserInfo === 'function';
}
