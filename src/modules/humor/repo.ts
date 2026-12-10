import { and, desc, eq, ilike, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { humorEntries } from "@/db/schema";
import { keysetBefore, parseKeysetCursor } from "@/modules/shared/keyset";
import { likeContains } from "@/modules/shared/like";
import { stampIfAnyChanged } from "@/modules/shared/edit-stamp";
import type { HumorPlatform } from "./url";

export type HumorSource = "bank" | "research";
export type HumorStatus = "pending" | "watched" | "failed";

export interface HumorEntryRow {
  id: string;
  userId: string;
  url: string;
  platform: HumorPlatform;
  source: HumorSource;
  title: string | null;
  note: string | null;
  status: HumorStatus;
  summary: string | null;
  tags: string[];
  analysis: Record<string, unknown> | null;
  trendMonth: string | null;
  watchedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface HumorListOptions {
  source?: HumorSource;
  status?: HumorStatus;
  q?: string;
  limit: number;
  cursor?: string;
}

// The caller's entries, newest first, (created_at, id) keyset-paged so a tie
// at a page boundary is never skipped (SHAN-513). `q` is a case-insensitive
// substring match on title, note, summary, url or any one tag; the pattern
// goes through likeContains so `_` and `%` match as themselves (SHAN-545).
// Every query is scoped to the owner.
export async function listHumorEntries(
  userId: string,
  opts: HumorListOptions,
): Promise<HumorEntryRow[]> {
  const conditions: SQL[] = [eq(humorEntries.userId, userId)];
  if (opts.source) conditions.push(eq(humorEntries.source, opts.source));
  if (opts.status) conditions.push(eq(humorEntries.status, opts.status));
  if (opts.q) {
    const pattern = likeContains(opts.q);
    conditions.push(
      or(
        ilike(humorEntries.title, pattern),
        ilike(humorEntries.note, pattern),
        ilike(humorEntries.summary, pattern),
        ilike(humorEntries.url, pattern),
        // One tag at a time, so a match never spans two tags.
        sql`exists (select 1 from unnest(${humorEntries.tags}) as t(tag) where t.tag ilike ${pattern})`,
      ) as SQL,
    );
  }
  const cursor = parseKeysetCursor(opts.cursor);
  if (cursor) conditions.push(keysetBefore(humorEntries.createdAt, humorEntries.id, cursor));

  const rows = await db
    .select()
    .from(humorEntries)
    .where(and(...conditions))
    .orderBy(desc(humorEntries.createdAt), desc(humorEntries.id))
    .limit(opts.limit);
  return rows as HumorEntryRow[];
}

// One entry, or null when it does not exist OR belongs to someone else; the
// route answers both with the same 404 so an id never confirms existence.
export async function getHumorEntry(id: string, userId: string): Promise<HumorEntryRow | null> {
  const [row] = await db
    .select()
    .from(humorEntries)
    .where(and(eq(humorEntries.id, id), eq(humorEntries.userId, userId)))
    .limit(1);
  return (row as HumorEntryRow | undefined) ?? null;
}

export type CreateHumorResult =
  | { entry: HumorEntryRow; duplicateId?: undefined }
  | { entry?: undefined; duplicateId: string };

// Insert a new entry (status 'pending'). `url` must already be normalized: the
// (user_id, url) unique constraint is the dedupe, so a second paste of the
// same clip comes back as { duplicateId } rather than a 500 or a second row.
// ON CONFLICT DO NOTHING keeps the race between two pastes inside Postgres.
// If the conflicting row is deleted between the insert and the lookup, the
// insert is tried once more.
export async function createHumorEntry(input: {
  userId: string;
  url: string;
  platform: HumorPlatform;
  source: HumorSource;
  title: string | null;
  note: string | null;
  trendMonth: string | null;
}): Promise<CreateHumorResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [row] = await db
      .insert(humorEntries)
      .values({
        userId: input.userId,
        url: input.url,
        platform: input.platform,
        source: input.source,
        title: input.title,
        note: input.note,
        trendMonth: input.trendMonth,
      })
      .onConflictDoNothing({ target: [humorEntries.userId, humorEntries.url] })
      .returning();
    if (row) return { entry: row as HumorEntryRow };

    const [existing] = await db
      .select({ id: humorEntries.id })
      .from(humorEntries)
      .where(and(eq(humorEntries.userId, input.userId), eq(humorEntries.url, input.url)))
      .limit(1);
    if (existing) return { duplicateId: existing.id };
  }
  throw new Error("humor entry insert conflicted on a row that no longer exists");
}

export interface HumorPatch {
  note?: string | null;
  title?: string | null;
  source?: HumorSource;
  trendMonth?: string | null;
  status?: HumorStatus;
  summary?: string | null;
  tags?: string[];
  analysis?: Record<string, unknown> | null;
  watchedAt?: Date | null;
}

// Built per call, not at module scope: a top-level `humorEntries.col` throws
// under a partial @/db/schema mock (see modules/shared/keyset.ts).
function patchColumns() {
  return {
    note: humorEntries.note,
    title: humorEntries.title,
    source: humorEntries.source,
    trendMonth: humorEntries.trendMonth,
    status: humorEntries.status,
    summary: humorEntries.summary,
    tags: humorEntries.tags,
    analysis: humorEntries.analysis,
    watchedAt: humorEntries.watchedAt,
  } as const;
}

// Owner-scoped partial update; only the fields present are written. Returns
// null when no row matched (missing OR not the owner).
//
// Setting status 'watched' without a watchedAt stamps watchedAt = now(), every
// time, as the API contract and the public docs say: a re-watch records when
// it happened. A caller that wants to keep or set a particular time sends
// watchedAt itself, and that value wins.
//
// updatedAt only moves when a patched column actually changes (the SHAN-763
// rule), so an agent re-posting the same analysis does not reorder anything
// or look like an edit. A 'watched' without watchedAt always counts as a
// change, because the fresh watchedAt stamp is one.
export async function updateHumorEntry(
  id: string,
  userId: string,
  patch: HumorPatch,
): Promise<HumorEntryRow | null> {
  const set: Record<string, unknown> = {};
  const changes: [AnyColumn, unknown][] = [];
  const columns = patchColumns();
  for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    const col = columns[key] as AnyColumn;
    set[key] = value;
    // sql.param with the column as encoder, so tags go out as one text[]
    // literal (a bare array in a sql template expands into a row constructor)
    // and analysis as JSON.
    changes.push([col, sql.param(value, col)]);
  }
  if (patch.status === "watched" && patch.watchedAt === undefined) {
    const stamp = sql`now()`;
    set.watchedAt = stamp;
    changes.push([humorEntries.watchedAt, stamp]);
  }
  set.updatedAt = stampIfAnyChanged(changes, humorEntries.updatedAt);

  const [row] = await db
    .update(humorEntries)
    .set(set)
    .where(and(eq(humorEntries.id, id), eq(humorEntries.userId, userId)))
    .returning();
  return (row as HumorEntryRow | undefined) ?? null;
}

export async function deleteHumorEntry(id: string, userId: string): Promise<boolean> {
  const result = await db
    .delete(humorEntries)
    .where(and(eq(humorEntries.id, id), eq(humorEntries.userId, userId)))
    .returning({ id: humorEntries.id });
  return result.length > 0;
}
