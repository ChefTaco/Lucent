import type { Journal } from './journal.js';

export async function flushProjections(
  journal: Journal,
  put: (entry: { revision: string; content: string }) => Promise<string>,
) {
  for (const entry of journal.pendingProjections()) {
    try {
      const memoryId = await put(entry);
      journal.db.transaction(() => {
        const update = journal.db
          .prepare('UPDATE lucent_projection_v1 SET memory_id=? WHERE revision=? AND memory_id IS NULL')
          .run(memoryId, entry.revision);
        if (update.changes)
          journal.append(entry.revision, 'memory_projection', { memoryId, revision: entry.revision });
      })();
    } catch {
      journal.append(entry.revision, 'projection_deferred', { reason: 'memory-unavailable' });
      break;
    }
  }
}
