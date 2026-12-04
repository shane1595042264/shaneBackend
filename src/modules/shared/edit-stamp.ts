// src/modules/shared/edit-stamp.ts
import { sql, type SQL } from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";

/**
 * SHAN-747: the value for an `editedAt` / `updatedAt` column in an edit's SET.
 *
 * Every comment editor (and the journal append editor) lets the author click
 * edit and then Save without touching the text. Stamping `now()` regardless
 * put an "edited" tag on the comment for good, for an edit that never
 * happened. This keeps the old stamp when the new content equals the stored
 * one. It is decided inside the UPDATE itself (the right-hand side of a SET
 * reads the row as it was), so there is no read-then-write window.
 */
export function stampIfChanged(contentCol: AnyColumn, next: string, stampCol: AnyColumn): SQL {
  return sql`case when ${contentCol} is distinct from ${next} then now() else ${stampCol} end`;
}

/**
 * SHAN-760: stampIfChanged for a patch of several columns. `now()` when any
 * patched column is distinct from its stored value, otherwise the old stamp.
 * An empty list changes nothing, so it keeps the old stamp too. `stamp` is
 * the value written on a change: `now()` by default, or e.g. the editor's id
 * for an `updatedBy` column (SHAN-762).
 */
export function stampIfAnyChanged(
  changes: [AnyColumn, unknown][],
  stampCol: AnyColumn,
  stamp: SQL = sql`now()`,
): SQL {
  if (changes.length === 0) return sql`${stampCol}`;
  const changed = sql.join(
    changes.map(([col, next]) => sql`${col} is distinct from ${next}`),
    sql` or `,
  );
  return sql`case when ${changed} then ${stamp} else ${stampCol} end`;
}
