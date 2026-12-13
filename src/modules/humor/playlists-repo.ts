import { and, desc, eq, sql, type AnyColumn } from "drizzle-orm";
import { db } from "@/db/client";
import { humorPlaylists } from "@/db/schema";
import { stampIfAnyChanged } from "@/modules/shared/edit-stamp";
import type { HumorPlatform } from "./url";

export type HumorSyncStatus = "ok" | "failed";

export interface HumorPlaylistRow {
  id: string;
  userId: string;
  url: string;
  platform: HumorPlatform;
  title: string | null;
  note: string | null;
  lastSyncedAt: Date | null;
  lastSyncStatus: HumorSyncStatus | null;
  lastSyncError: string | null;
  itemCount: number | null;
  createdAt: Date;
  updatedAt: Date;
}

// The caller's playlists, newest first by (created_at, id), at most `limit`.
// A playlist is registered once and synced many times, so there are few of
// them and one page is the whole list. Every query is scoped to the owner.
export async function listHumorPlaylists(userId: string, limit: number): Promise<HumorPlaylistRow[]> {
  const rows = await db
    .select()
    .from(humorPlaylists)
    .where(eq(humorPlaylists.userId, userId))
    .orderBy(desc(humorPlaylists.createdAt), desc(humorPlaylists.id))
    .limit(limit);
  return rows as HumorPlaylistRow[];
}

export type CreateHumorPlaylistResult =
  | { playlist: HumorPlaylistRow; duplicateId?: undefined }
  | { playlist?: undefined; duplicateId: string };

// Register a playlist. `url` must already be normalized (normalizePlaylistUrl,
// an entry's normalizeHumorUrl plus no trailing "/" on the path): the
// (user_id, url) unique constraint is the dedupe, so a second registration of
// the same playlist comes back as { duplicateId } rather than a 500 or a
// second row. ON CONFLICT DO NOTHING keeps the race inside Postgres; if the
// conflicting row is deleted between the insert and the lookup, the insert is
// tried once more (as entries do).
export async function createHumorPlaylist(input: {
  userId: string;
  url: string;
  platform: HumorPlatform;
  title: string | null;
  note: string | null;
}): Promise<CreateHumorPlaylistResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [row] = await db
      .insert(humorPlaylists)
      .values({
        userId: input.userId,
        url: input.url,
        platform: input.platform,
        title: input.title,
        note: input.note,
      })
      .onConflictDoNothing({ target: [humorPlaylists.userId, humorPlaylists.url] })
      .returning();
    if (row) return { playlist: row as HumorPlaylistRow };

    const [existing] = await db
      .select({ id: humorPlaylists.id })
      .from(humorPlaylists)
      .where(and(eq(humorPlaylists.userId, input.userId), eq(humorPlaylists.url, input.url)))
      .limit(1);
    if (existing) return { duplicateId: existing.id };
  }
  throw new Error("humor playlist insert conflicted on a row that no longer exists");
}

export interface HumorPlaylistPatch {
  title?: string | null;
  note?: string | null;
  lastSyncedAt?: Date | null;
  lastSyncStatus?: HumorSyncStatus | null;
  lastSyncError?: string | null;
  itemCount?: number | null;
}

// Built per call, not at module scope: a top-level `humorPlaylists.col`
// throws under a partial @/db/schema mock (see modules/shared/keyset.ts).
function patchColumns() {
  return {
    title: humorPlaylists.title,
    note: humorPlaylists.note,
    lastSyncedAt: humorPlaylists.lastSyncedAt,
    lastSyncStatus: humorPlaylists.lastSyncStatus,
    lastSyncError: humorPlaylists.lastSyncError,
    itemCount: humorPlaylists.itemCount,
  } as const;
}

// Owner-scoped partial update; only the fields present are written. Returns
// null when no row matched (missing OR not the owner). The url is never
// patched: the route refuses a body that names it.
//
// updatedAt only moves when a patched column actually changes (the SHAN-763
// rule, as entries do), so an agent re-posting an identical sync report does
// not look like an edit. A sync normally sends a fresh lastSyncedAt, which is
// a change.
export async function updateHumorPlaylist(
  id: string,
  userId: string,
  patch: HumorPlaylistPatch,
): Promise<HumorPlaylistRow | null> {
  const set: Record<string, unknown> = {};
  const changes: [AnyColumn, unknown][] = [];
  const columns = patchColumns();
  for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    const col = columns[key] as AnyColumn;
    set[key] = value;
    // sql.param with the column as encoder, so a Date goes out the way the
    // timestamp column writes it.
    changes.push([col, sql.param(value, col)]);
  }
  set.updatedAt = stampIfAnyChanged(changes, humorPlaylists.updatedAt);

  const [row] = await db
    .update(humorPlaylists)
    .set(set)
    .where(and(eq(humorPlaylists.id, id), eq(humorPlaylists.userId, userId)))
    .returning();
  return (row as HumorPlaylistRow | undefined) ?? null;
}

// Hard delete of the playlist row only: the entries a sync added are separate
// rows in humor_entries with no link back, so they stay.
export async function deleteHumorPlaylist(id: string, userId: string): Promise<boolean> {
  const result = await db
    .delete(humorPlaylists)
    .where(and(eq(humorPlaylists.id, id), eq(humorPlaylists.userId, userId)))
    .returning({ id: humorPlaylists.id });
  return result.length > 0;
}
