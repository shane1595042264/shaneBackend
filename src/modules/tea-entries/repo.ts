import { timingSafeEqual } from "node:crypto";
import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { teaEntries } from "@/db/schema";
import { keysetBefore, parseKeysetCursor } from "@/modules/shared/keyset";

// Mirrors EXCERPT_SOURCE_LEN in journal entries-repo. 500 source chars is well
// over the ~140 the FE renders, leaving slack for markdown-strip + ellipsis.
const EXCERPT_SOURCE_LEN = 500;

export interface TeaEntryRow {
  id: string;
  authorId: string;
  authorTimezone: string | null;
  title: string | null;
  content: string;
  pin: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface TeaEntrySummary {
  id: string;
  authorId: string;
  title: string | null;
  contentExcerpt: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// Constant-time compare so PIN verify can't be timing-leaked. Buffers of
// unequal length short-circuit to false because timingSafeEqual throws on
// length mismatch.
export function verifyPin(submitted: string, stored: string): boolean {
  const a = Buffer.from(submitted);
  const b = Buffer.from(stored);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function createTeaEntry(input: {
  authorId: string;
  authorTimezone?: string | null;
  title: string | null;
  content: string;
  pin: string;
}): Promise<TeaEntryRow> {
  const [row] = await db
    .insert(teaEntries)
    .values({
      authorId: input.authorId,
      authorTimezone: input.authorTimezone ?? null,
      title: input.title,
      content: input.content,
      pin: input.pin,
    })
    .returning();
  return row as TeaEntryRow;
}

export async function getTeaEntryById(id: string): Promise<TeaEntryRow | null> {
  const [row] = await db
    .select()
    .from(teaEntries)
    .where(eq(teaEntries.id, id))
    .limit(1);
  return (row as TeaEntryRow | undefined) ?? null;
}

// Opt-in keyset pagination. With no opts the full list is returned (legacy
// behavior). Pass { limit, cursor } to page: cursor is the compound keyset
// cursor for the last row of the previous page, seeked via the (author_id,
// created_at) index (tea_entries_author_created_idx). Mirrors the loans/trips
// contract (SHAN-335/336), including the id tiebreaker added in SHAN-513.
export async function listTeaEntriesForAuthor(
  authorId: string,
  opts: { limit?: number; cursor?: string } = {},
): Promise<TeaEntrySummary[]> {
  const conditions = [eq(teaEntries.authorId, authorId)];
  const cursor = parseKeysetCursor(opts.cursor);
  if (cursor) conditions.push(keysetBefore(teaEntries.createdAt, teaEntries.id, cursor));

  const query = db
    .select({
      id: teaEntries.id,
      authorId: teaEntries.authorId,
      title: teaEntries.title,
      // SQL-side substring keeps the wire payload small even for long entries;
      // the caller is the author so this leaks nothing (PIN gate only applies
      // to non-authors fetching a single entry).
      contentExcerpt: sql<string | null>`substring(${teaEntries.content} from 1 for ${EXCERPT_SOURCE_LEN})`,
      createdAt: teaEntries.createdAt,
      updatedAt: teaEntries.updatedAt,
    })
    .from(teaEntries)
    .where(and(...conditions))
    .orderBy(desc(teaEntries.createdAt), desc(teaEntries.id));

  const rows = opts.limit ? await query.limit(opts.limit) : await query;
  return rows as TeaEntrySummary[];
}

export async function deleteTeaEntry(id: string, authorId: string): Promise<boolean> {
  const result = await db
    .delete(teaEntries)
    .where(and(eq(teaEntries.id, id), eq(teaEntries.authorId, authorId)))
    .returning({ id: teaEntries.id });
  return result.length > 0;
}

// Author-scoped partial update. Returns the merged row, or null when no row
// matched (entry missing OR caller is not the author — collapsed to the same
// 404 in the route so we don't leak existence to non-authors).
export async function updateTeaEntry(
  id: string,
  authorId: string,
  patch: { title?: string | null; content?: string; pin?: string },
): Promise<TeaEntryRow | null> {
  const set: Record<string, unknown> = {};
  // SHAN-754: the edit page always sends title, content and pin, so a Save
  // that changes nothing used to move updatedAt and tag the entry "edited"
  // for good. Stamp now() only when a patched field differs from the stored
  // one. Decided inside the UPDATE (the SET reads the old row), like
  // stampIfChanged in shared/edit-stamp.ts, so there is no read-then-write gap.
  const changed: SQL[] = [];
  if (patch.title !== undefined) {
    set.title = patch.title;
    changed.push(sql`${teaEntries.title} is distinct from ${patch.title}`);
  }
  if (patch.content !== undefined) {
    set.content = patch.content;
    changed.push(sql`${teaEntries.content} is distinct from ${patch.content}`);
  }
  if (patch.pin !== undefined) {
    set.pin = patch.pin;
    changed.push(sql`${teaEntries.pin} is distinct from ${patch.pin}`);
  }
  set.updatedAt = changed.length
    ? sql`case when ${or(...changed)} then now() else ${teaEntries.updatedAt} end`
    : new Date();

  const [row] = await db
    .update(teaEntries)
    .set(set)
    .where(and(eq(teaEntries.id, id), eq(teaEntries.authorId, authorId)))
    .returning();
  return (row as TeaEntryRow | undefined) ?? null;
}
