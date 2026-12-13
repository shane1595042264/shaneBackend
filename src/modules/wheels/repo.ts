import { and, desc, eq, ne, sql, type AnyColumn } from "drizzle-orm";
import { db } from "@/db/client";
import { wheelTemplates } from "@/db/schema";
import { stampIfAnyChanged } from "@/modules/shared/edit-stamp";

export interface WheelTemplateRow {
  id: string;
  userId: string;
  name: string;
  entries: string[];
  createdAt: Date;
  updatedAt: Date;
}

// Templates are few per user, so the list is one page, most recently
// saved first, (updated_at, id) so a tie has a stable order.
export const WHEEL_LIST_MAX = 200;

export async function listWheelTemplates(userId: string): Promise<WheelTemplateRow[]> {
  const rows = await db
    .select()
    .from(wheelTemplates)
    .where(eq(wheelTemplates.userId, userId))
    .orderBy(desc(wheelTemplates.updatedAt), desc(wheelTemplates.id))
    .limit(WHEEL_LIST_MAX);
  return rows as WheelTemplateRow[];
}

// One template, or null when it does not exist OR belongs to someone else;
// the route answers both with the same 404.
export async function getWheelTemplate(id: string, userId: string): Promise<WheelTemplateRow | null> {
  const [row] = await db
    .select()
    .from(wheelTemplates)
    .where(and(eq(wheelTemplates.id, id), eq(wheelTemplates.userId, userId)))
    .limit(1);
  return (row as WheelTemplateRow | undefined) ?? null;
}

// The caller's template with this name ignoring case (the unique index is on
// (user_id, lower(name))), other than `exceptId`.
async function findByName(userId: string, name: string, exceptId?: string): Promise<string | null> {
  const conditions = [
    eq(wheelTemplates.userId, userId),
    sql`lower(${wheelTemplates.name}) = lower(${name})`,
  ];
  if (exceptId) conditions.push(ne(wheelTemplates.id, exceptId));
  const [row] = await db
    .select({ id: wheelTemplates.id })
    .from(wheelTemplates)
    .where(and(...conditions))
    .limit(1);
  return row?.id ?? null;
}

export type WheelWriteResult =
  | { template: WheelTemplateRow; duplicateId?: undefined }
  | { template?: undefined; duplicateId: string };

// Insert a template. A name the caller already uses (any case) comes back as
// { duplicateId } rather than a 500 or a second row: ON CONFLICT DO NOTHING
// keeps the race between two saves inside Postgres (the name index is the
// table's only unique besides the random pk). If the conflicting row is
// deleted between the insert and the lookup, the insert is tried once more.
export async function createWheelTemplate(input: {
  userId: string;
  name: string;
  entries: string[];
}): Promise<WheelWriteResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [row] = await db
      .insert(wheelTemplates)
      .values({ userId: input.userId, name: input.name, entries: input.entries })
      .onConflictDoNothing()
      .returning();
    if (row) return { template: row as WheelTemplateRow };

    const existing = await findByName(input.userId, input.name);
    if (existing) return { duplicateId: existing };
  }
  throw new Error("wheel template insert conflicted on a row that no longer exists");
}

export interface WheelPatch {
  name?: string;
  entries?: string[];
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
}

// Owner-scoped partial update. Returns null when no row matched (missing OR
// not the owner), { duplicateId } when a rename takes a name another of the
// caller's templates already has. Renaming a template to its own name in a
// different case is not a clash: the index compares the row with itself.
//
// updatedAt only moves when a patched value actually changes (the SHAN-763
// rule), so saving an untouched wheel does not reorder the list.
export async function updateWheelTemplate(
  id: string,
  userId: string,
  patch: WheelPatch,
): Promise<WheelWriteResult | null> {
  const set: Record<string, unknown> = {};
  const changes: [AnyColumn, unknown][] = [];
  if (patch.name !== undefined) {
    set.name = patch.name;
    changes.push([wheelTemplates.name, sql.param(patch.name, wheelTemplates.name)]);
  }
  if (patch.entries !== undefined) {
    set.entries = patch.entries;
    // sql.param with the column as encoder: a bare JS array inside a sql
    // template expands into a row constructor, not one text[] value.
    changes.push([wheelTemplates.entries, sql.param(patch.entries, wheelTemplates.entries)]);
  }
  set.updatedAt = stampIfAnyChanged(changes, wheelTemplates.updatedAt);

  try {
    const [row] = await db
      .update(wheelTemplates)
      .set(set)
      .where(and(eq(wheelTemplates.id, id), eq(wheelTemplates.userId, userId)))
      .returning();
    return row ? { template: row as WheelTemplateRow } : null;
  } catch (err) {
    if (patch.name === undefined || !isUniqueViolation(err)) throw err;
    const clash = await findByName(userId, patch.name, id);
    if (clash) return { duplicateId: clash };
    throw err;
  }
}

export async function deleteWheelTemplate(id: string, userId: string): Promise<boolean> {
  const result = await db
    .delete(wheelTemplates)
    .where(and(eq(wheelTemplates.id, id), eq(wheelTemplates.userId, userId)))
    .returning({ id: wheelTemplates.id });
  return result.length > 0;
}
