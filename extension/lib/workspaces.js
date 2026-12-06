// Archiving controls attention and collection, independently of whether a
// question was answered. Legacy `status: 'done'` records stay accessible.
export const isArchived = journey => !!journey?.archivedAt;

export const isScratchWorkspace = journey => journey?.kind === 'scratch' || journey?.name === 'Scratch';

export function requireCollectingWorkspace(journey) {
  if (!journey) throw new Error('This workspace no longer exists.');
  if (isArchived(journey)) throw new Error('Resume research before saving new evidence to this workspace.');
  return journey;
}
