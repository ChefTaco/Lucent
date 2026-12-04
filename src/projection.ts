import { z } from 'zod';
import type { Journal } from './journal.js';

export const projectionTypeSchema = z.enum(['self_knowledge', 'developmental']);
export const relationshipTypeSchema = z.enum(['supports', 'contradicts', 'supersedes', 'derived_from']);
/** Typed fields every new projection payload carries. `target_revision` names another Lucent projection. */
export const typedProjectionSchema = z
  .object({
    type: projectionTypeSchema,
    confidence: z.number().min(0).max(1).nullable(),
    relationships: z
      .array(z.object({ type: relationshipTypeSchema, target_revision: z.string().min(1).max(128) }).strict())
      .max(16),
  })
  .passthrough();
export type TypedProjection = z.infer<typeof typedProjectionSchema>;
export type ProjectionEntry = {
  revision: string;
  content: string;
  /** Present only for typed payloads. Relationships are resolved to already-projected memory ids. */
  type?: TypedProjection['type'];
  confidence?: number;
  relationships?: { type: TypedProjection['relationships'][number]['type']; target_memory_id: string }[];
};

/**
 * Parse the typed fields of a stored payload and resolve each relationship target to the memory id of an
 * earlier projection. Unknown or unprojected targets are left out rather than invented.
 */
export function typedEntry(journal: Journal, entry: { revision: string; content: string }): ProjectionEntry {
  let parsed: TypedProjection;
  try {
    const result = typedProjectionSchema.safeParse(JSON.parse(entry.content));
    if (!result.success) return entry;
    parsed = result.data;
  } catch {
    return entry;
  }
  const relationships = parsed.relationships.flatMap((link) => {
    const memory = link.target_revision === entry.revision ? null : journal.projectionMemory(link.target_revision);
    return memory ? [{ type: link.type, target_memory_id: memory }] : [];
  });
  return {
    ...entry,
    type: parsed.type,
    ...(parsed.confidence === null ? {} : { confidence: parsed.confidence }),
    relationships,
  };
}

export async function flushProjections(journal: Journal, put: (entry: ProjectionEntry) => Promise<string>) {
  for (const raw of journal.pendingProjections()) {
    const entry = typedEntry(journal, raw);
    let memoryId: string;
    try {
      memoryId = await put(entry);
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
      if (status !== 400 && status !== 413 && status !== 422) {
        journal.append(entry.revision, 'projection_deferred', { reason: 'memory-unavailable' });
        break;
      }
      journal.db.transaction(() => {
        const rejected = journal.db.prepare(`
          INSERT OR IGNORE INTO lucent_projection_rejections_v1
          SELECT revision, ? FROM lucent_projection_v1 WHERE revision=? AND memory_id IS NULL
        `).run(status, entry.revision);
        if (rejected.changes) journal.append(entry.revision, 'projection_rejected', { status });
      })();
      continue;
    }
    journal.db.transaction(() => {
      const update = journal.db
        .prepare('UPDATE lucent_projection_v1 SET memory_id=? WHERE revision=? AND memory_id IS NULL')
        .run(memoryId, entry.revision);
      if (update.changes) {
        // A successful dispatch can race an earlier rejection. Keep the confirmed receipt.
        journal.db.prepare('DELETE FROM lucent_projection_rejections_v1 WHERE revision=?').run(entry.revision);
        journal.append(entry.revision, 'memory_projection', {
          memoryId,
          revision: entry.revision,
          ...(entry.type ? { type: entry.type, relationships: entry.relationships ?? [] } : {}),
        });
      }
    })();
  }
}

/** True when an error came from the client rejecting the input shape before any request was made. */
export function isInputShapeError(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    ((error as { name?: unknown }).name === 'ZodError' || Array.isArray((error as { issues?: unknown }).issues))
  );
}
