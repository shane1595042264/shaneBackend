import { and, desc, eq, lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { journalEntries, journalVersions, users } from "@/db/schema";
import { hashContent } from "./entries-repo";
import { VersionNotFoundError } from "@/modules/shared/domain-errors";

export class VersionConflictError extends Error {
  constructor(public currentVersionNum: number) {
    super("VersionConflict");
    this.name = "VersionConflict";
  }
}

interface AppendInput {
  entryId: string;
  editorId: string;
  content: string;
  ifMatchVersionNum: number;
  source?: "direct" | "suggestion" | "revert";
  suggestionId?: string;
}

/**
 * SHAN-587: lock the entry row before reading the latest version. Without it
 * two writes carrying the same If-Match (a retried revert, or a revert racing
 * an approve) both read N under READ COMMITTED, both pass the check, and the
 * second insert of N + 1 dies on the (entry_id, version_num) unique key as a
 * 500. With it, the loser waits, reads N + 1 and throws VersionConflictError,
 * which the routes answer with the 409 the If-Match contract promises.
 */
export async function appendDirectVersion(input: AppendInput) {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(eq(journalEntries.id, input.entryId))
      .limit(1)
      .for("update");

    const [latest] = await tx
      .select({
        versionNum: journalVersions.versionNum,
        id: journalVersions.id,
        contentHash: journalVersions.contentHash,
      })
      .from(journalVersions)
      .where(eq(journalVersions.entryId, input.entryId))
      .orderBy(desc(journalVersions.versionNum))
      .limit(1);

    if (!latest || latest.versionNum !== input.ifMatchVersionNum) {
      throw new VersionConflictError(latest?.versionNum ?? 0);
    }

    // SHAN-770: a revert to the version that is already current is not an
    // edit. Answer with that version and write nothing, so the history gains
    // no empty entry and editCount and updatedAt stay put. After the If-Match
    // check on purpose: a stale header is still a 409. Mirrors the blog's
    // SHAN-759.
    const contentHash = hashContent(input.content);
    if (latest.contentHash === contentHash) return latest;

    const [version] = await tx
      .insert(journalVersions)
      .values({
        entryId: input.entryId,
        versionNum: latest.versionNum + 1,
        content: input.content,
        contentHash,
        editorId: input.editorId,
        source: input.source ?? "direct",
        suggestionId: input.suggestionId,
        parentVersionId: latest.id,
      })
      .returning();

    await tx
      .update(journalEntries)
      .set({
        currentVersionId: version.id,
        editCount: sql`${journalEntries.editCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(journalEntries.id, input.entryId));

    return version;
  });
}

// Every column of journal_versions EXCEPT `content`. Versions are append-only
// and never pruned, so a list built with getTableColumns() carried one full copy
// of the entry body per edit and grew without bound (SHAN-461). Callers that
// need a body read it from GET /entries/:date/versions/:num, one at a time.
const versionListColumns = {
  id: journalVersions.id,
  entryId: journalVersions.entryId,
  versionNum: journalVersions.versionNum,
  contentHash: journalVersions.contentHash,
  editorId: journalVersions.editorId,
  source: journalVersions.source,
  suggestionId: journalVersions.suggestionId,
  parentVersionId: journalVersions.parentVersionId,
  createdAt: journalVersions.createdAt,
};

export async function listVersions(
  entryId: string,
  opts: { limit: number; cursor?: number }
) {
  const conditions = [eq(journalVersions.entryId, entryId)];
  // Keyset on versionNum rather than createdAt (the cursor column everywhere
  // else): it is unique per entry, dense from 1, and already the sort key, so
  // it can't skip or repeat a row the way a bare timestamp can. The timestamp
  // lists carry a row-id tiebreaker for the same reason now — see
  // modules/shared/keyset.ts (SHAN-513) — but a dense sequence is still the
  // better key when one exists, because it needs no subquery to compare.
  if (opts.cursor !== undefined) {
    conditions.push(lt(journalVersions.versionNum, opts.cursor));
  }
  const rows = await db
    .select({
      ...versionListColumns,
      editorName: users.name,
      editorAvatarUrl: users.avatarUrl,
    })
    .from(journalVersions)
    .leftJoin(users, eq(users.id, journalVersions.editorId))
    .where(and(...conditions))
    .orderBy(desc(journalVersions.versionNum))
    .limit(opts.limit);
  return rows.map(({ editorName, editorAvatarUrl, ...version }) => ({
    ...version,
    editor: { id: version.editorId, name: editorName, avatarUrl: editorAvatarUrl },
  }));
}

export async function getVersion(entryId: string, versionNum: number) {
  const [row] = await db
    .select()
    .from(journalVersions)
    .where(and(eq(journalVersions.entryId, entryId), eq(journalVersions.versionNum, versionNum)))
    .limit(1);
  return row ?? null;
}

export async function revertToVersion(
  entryId: string,
  targetVersionNum: number,
  editorId: string,
  ifMatchVersionNum: number
) {
  const target = await getVersion(entryId, targetVersionNum);
  if (!target) throw new VersionNotFoundError();
  return appendDirectVersion({
    entryId,
    editorId,
    content: target.content,
    ifMatchVersionNum,
    source: "revert",
  });
}
