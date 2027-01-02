// src/modules/journal/routes.ts
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { zValidator } from "@/modules/shared/zod-validator";
import { readIfMatch } from "@/modules/shared/if-match";
import {
  SuggestionNotPendingError,
  VersionNotFoundError,
} from "@/modules/shared/domain-errors";
import { requireAuth, optionalAuth, requireScope, requireAnyScope } from "@/modules/auth/middleware";
import { getUserTimezone } from "@/modules/auth/user-prefs";
import { listEntries, getEntryByDate, createEntry, softDeleteEntry } from "./entries-repo";
import {
  createAppend,
  getAppend,
  listAppendsForEntry,
  updateAppend,
  softDeleteAppend,
} from "./appends-repo";
import { recordActivity, listActivity, listActivityForEntry } from "./activity-repo";
import { noteMetaSchema } from "@/modules/ai/note-schemas";
import { queueNoteForKnowledge } from "@/modules/knowledge/ingest";
import { eq, and, desc, asc, lt, gt } from "drizzle-orm";
import { db } from "@/db/client";
import { journalEntries } from "@/db/schema";
import {
  listVersions,
  getVersion,
  revertToVersion,
  VersionConflictError,
} from "./versions-repo";
import {
  createSuggestion,
  getSuggestion,
  listSuggestionsForEntry,
  approveSuggestion,
  rejectSuggestion,
  withdrawSuggestion,
  inboxFor,
} from "./suggestions-repo";
import {
  createComment,
  listForEntry as listCommentsForEntry,
  updateComment as updateCommentRepo,
  deleteComment as deleteCommentRepo,
  getComment,
} from "./comments-repo";
import { insertImage, getImageById, countUploadsInWindow } from "./images-repo";
import { sniffImageMime } from "@/modules/shared/image-validate";
import {
  toggleEntryReaction,
  toggleCommentReaction,
  isAllowedEmoji,
  summarizeEntryReactions,
  listMyReactionsForEntry,
  summarizeCommentReactions,
  listMyReactionsForComment,
} from "./reactions-repo";
import {
  isoDate,
  containsInFlightUpload,
  IN_FLIGHT_UPLOAD_MESSAGE,
  MAX_MARKDOWN_BODY,
  MAX_MARKDOWN_BODY_MESSAGE,
  int4Positive,
  int4PositiveParam,
  dropLoneSurrogates,
  uuidId,
} from "@/modules/shared/validators";
import { createPATRateLimit, createPaidRateLimit } from "@/modules/shared/rate-limit";
import { journalAccessRoutes } from "./access-routes";
import { requireJournalMembership } from "./access-middleware";
import { encodeKeysetCursor, keysetCursorParam } from "@/modules/shared/keyset";
import { readForm, UNREADABLE_FORM } from "@/modules/shared/read-body";

const noInFlightUpload = (v: string) => !containsInFlightUpload(v);

// Per-PAT rolling-60s rate limits on the journal write surface. JWTs bypass
// (tokenId is null for browser sessions). Buckets are per-scope so a busy
// commenter doesn't lock out their own reactions, etc.
const entriesWriteLimit = createPATRateLimit({
  bucket: "journal-entries-write",
  limitPerMinute: 30,
});
const suggestionsWriteLimit = createPATRateLimit({
  bucket: "journal-suggestions-write",
  limitPerMinute: 30,
});
// A pinned note by the site owner is also read by the model (knowledge/ingest).
const noteCardLimit = createPaidRateLimit({ bucket: "notes-to-cards", limitPerMinute: 30, limitPerDay: 500 });
const commentsWriteLimit = createPATRateLimit({
  bucket: "journal-comments-write",
  limitPerMinute: 30,
});
const reactionsWriteLimit = createPATRateLimit({
  bucket: "journal-reactions-write",
  limitPerMinute: 60,
});

type Vars = {
  Variables: { userId: string | null; tokenScopes: string[] | null; tokenId: string | null };
};
export const journalRoutes = new Hono<Vars>();

// Audit-trail helpers (SHAN-483).
//
// tokenId is set by the auth middleware for PAT requests and null for browser
// sessions. Persisting it is what lets the feed distinguish "Shane" from
// "Shane via jira-worker" — both resolve to the same userId, so without this
// an agent's writes are invisible as agent writes.
const actorTokenId = (c: { get: (k: "tokenId") => string | null }) => c.get("tokenId") ?? null;

/**
 * Look up an entry's date from its id, for audit rows on routes keyed by a
 * comment/suggestion id rather than a :date. Returns null if the entry is
 * gone, in which case we skip the audit row rather than fail the request.
 */
async function entryDateById(entryId: string): Promise<string | null> {
  const [row] = await db
    .select({ date: journalEntries.date })
    .from(journalEntries)
    .where(eq(journalEntries.id, entryId))
    .limit(1);
  return row?.date ?? null;
}

// Invite-only membership + request-access API (SHAN-474). Mounted ahead of the
// /entries routes; the path prefixes are disjoint so ordering is cosmetic.
//
// This is the one sub-router with no requireJournalMembership on it: it is the
// door, so it cannot be behind itself. Every other route below carries the
// gate (SHAN-475), with GET /images/:id the single further exemption — see the
// comment there.
journalRoutes.route("/access", journalAccessRoutes);

const dateParam = z.object({ date: isoDate });
// Guards the :id path param on suggestion/comment routes. Without this a
// malformed id reaches the Postgres uuid column and throws "invalid input
// syntax for type uuid", surfacing as a misleading 500 instead of a 400.
const uuidParam = z.object({ id: uuidId() });

// Pagination for the version list. The cursor is the versionNum of the last row
// on the previous page; the list is descending, so the next page is everything
// below it. z.coerce because it arrives as a query string.
// SHAN-529: bounded to the int4 range — journal_versions.version_num is an int4
// column, so a larger cursor throws "out of range for type integer" and 500s
// rather than returning an empty page.
const versionsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: int4PositiveParam.optional(),
});

export const listQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  q: z.string().trim().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  // SHAN-373: validate as an ISO date, not z.string().datetime(). The journal
  // cursor is the entry `date` (YYYY-MM-DD) that nextCursor emits below — unlike
  // trips/loans/tea-entries (SHAN-372), which paginate by a createdAt timestamp.
  // Without this, a malformed cursor reaches `lt(journalEntries.date, ...)` and
  // Postgres throws "invalid input syntax for type date" → a misleading 500.
  cursor: isoDate.optional(),
});

export const createBody = z.object({
  date: isoDate,
  // .trim() strips incidental leading/trailing whitespace (internal markdown
  // whitespace is preserved) so a whitespace-only body 400s instead of storing
  // a blank entry — same hardening as suggestion reason (below), loans
  // (SHAN-428) and trip-groups collaborative text (SHAN-427).
  content: z
    .string()
    .trim()
    .min(1)
    .max(MAX_MARKDOWN_BODY, { message: MAX_MARKDOWN_BODY_MESSAGE })
    .refine(noInFlightUpload, { message: IN_FLIGHT_UPLOAD_MESSAGE }),
});

journalRoutes.get("/entries", optionalAuth, requireJournalMembership, zValidator("query", listQuery), async (c) => {
  const query = c.req.valid("query");
  const entries = await listEntries({
    from: query.from,
    to: query.to,
    q: query.q,
    limit: query.limit,
    cursorDate: query.cursor,
  });
  const nextCursor = entries.length === query.limit ? entries[entries.length - 1].date : null;
  return c.json({ entries, nextCursor });
});

journalRoutes.get("/entries/:date", optionalAuth, requireJournalMembership, zValidator("param", dateParam), async (c) => {
  const { date } = c.req.valid("param");
  const row = await getEntryByDate(date);
  if (!row) return c.json({ error: "Not found" }, 404);
  const appends = await listAppendsForEntry(row.entry.id);
  return c.json({
    entry: row.entry,
    author: row.author,
    content: row.currentVersion?.content ?? "",
    currentVersionNum: row.currentVersion?.versionNum ?? 1,
    appends,
  });
});

journalRoutes.post(
  "/entries",
  requireAuth,
  requireJournalMembership,
  requireScope("entries:write"),
  entriesWriteLimit,
  zValidator("json", createBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date, content } = c.req.valid("json");
    try {
      const authorTimezone = await getUserTimezone(userId);
      const result = await createEntry({ date, authorId: userId, authorTimezone, content });
      await recordActivity({
        entryId: result.entry.id,
        entryDate: date,
        action: "entry.create",
        targetType: "entry",
        targetId: result.entry.id,
        actorId: userId,
        actorTokenId: actorTokenId(c),
        detail: { versionNum: 1, contentLength: content.length },
      });
      return c.json({ entry: result.entry, currentVersionNum: 1 }, 201);
    } catch (err: any) {
      if (err?.code === "23505" || err?.cause?.code === "23505") {
        return c.json({ error: "Entry for this date already exists" }, 409);
      }
      throw err;
    }
  }
);

journalRoutes.delete(
  "/entries/:date",
  requireAuth,
  requireJournalMembership,
  requireScope("entries:write"),
  entriesWriteLimit,
  zValidator("param", dateParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date } = c.req.valid("param");
    // Read the entry before the delete so the audit row can carry its id —
    // softDeleteEntry only reports whether a row matched.
    const existing = await getEntryByDate(date);
    const ok = await softDeleteEntry(date, userId);
    if (!ok) return c.json({ error: "Not found or not author" }, 404);
    await recordActivity({
      entryId: existing?.entry.id ?? null,
      entryDate: date,
      action: "entry.delete",
      targetType: "entry",
      targetId: existing?.entry.id ?? null,
      actorId: userId,
      actorTokenId: actorTokenId(c),
    });
    return c.body(null, 204);
  }
);

const revertBody = z.object({ target_version_num: int4Positive });
const versionNumParam = z.object({
  date: isoDate,
  num: int4PositiveParam,
});

// Ungated on purpose: a constant 405 for everyone discloses nothing, and
// answering "method not allowed" before "not a member" keeps the append-only
// contract obvious to any client that guesses at PATCH.
journalRoutes.patch("/entries/:date", zValidator("param", dateParam), async (c) =>
  c.json(
    { error: "Entries are append-only; use POST /api/journal/entries/:date/appends" },
    405
  )
);

export const appendBody = z.object({
  content: z
    .string()
    .trim()
    .min(1)
    .max(MAX_MARKDOWN_BODY, { message: MAX_MARKDOWN_BODY_MESSAGE })
    .refine(noInFlightUpload, { message: IN_FLIGHT_UPLOAD_MESSAGE }),
});

journalRoutes.post(
  "/entries/:date/appends",
  requireAuth,
  requireJournalMembership,
  requireScope("entries:write"),
  entriesWriteLimit,
  zValidator("param", dateParam),
  zValidator("json", appendBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date } = c.req.valid("param");
    const { content } = c.req.valid("json");

    const row = await getEntryByDate(date);
    if (!row) return c.json({ error: "Not found" }, 404);
    if (row.entry.authorId !== userId) {
      return c.json({ error: "Only the author can append" }, 403);
    }

    const authorTimezone = await getUserTimezone(userId);
    const append = await createAppend({
      entryId: row.entry.id,
      authorId: userId,
      authorTimezone,
      content,
    });
    await recordActivity({
      entryId: row.entry.id,
      entryDate: date,
      action: "append.create",
      targetType: "append",
      targetId: append.id,
      actorId: userId,
      actorTokenId: actorTokenId(c),
      detail: { contentLength: content.length },
    });
    return c.json({ append }, 201);
  }
);

const appendIdParam = z.object({ date: isoDate, id: uuidId() });

// SHAN-483: appends were POST/GET-only, so an agent that posted duplicate
// content had no way to take it back. These two routes close that hole.
// Author-only, same scope and rate-limit bucket as the create above.
journalRoutes.patch(
  "/entries/:date/appends/:id",
  requireAuth,
  requireJournalMembership,
  requireScope("entries:write"),
  entriesWriteLimit,
  zValidator("param", appendIdParam),
  zValidator("json", appendBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date, id } = c.req.valid("param");
    const { content } = c.req.valid("json");

    const row = await getEntryByDate(date);
    if (!row) return c.json({ error: "Not found" }, 404);

    // SHAN-747: read the stored text so a save that changes nothing leaves no
    // append.update row. The repo keeps the old editedAt on its own.
    const before = await getAppend(id);
    const updated = await updateAppend({
      id,
      entryId: row.entry.id,
      authorId: userId,
      content,
    });
    // One 404 for "no such append", "not yours" and "already deleted": the
    // distinction would tell a non-author which append ids exist.
    if (!updated) return c.json({ error: "Not found or not author" }, 404);
    if (before?.content === content) return c.json({ append: updated });

    await recordActivity({
      entryId: row.entry.id,
      entryDate: date,
      action: "append.update",
      targetType: "append",
      targetId: updated.id,
      actorId: userId,
      actorTokenId: actorTokenId(c),
      detail: { contentLength: content.length },
    });
    return c.json({ append: updated });
  }
);

journalRoutes.delete(
  "/entries/:date/appends/:id",
  requireAuth,
  requireJournalMembership,
  requireScope("entries:write"),
  entriesWriteLimit,
  zValidator("param", appendIdParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date, id } = c.req.valid("param");

    const row = await getEntryByDate(date);
    if (!row) return c.json({ error: "Not found" }, 404);

    const deleted = await softDeleteAppend({ id, entryId: row.entry.id, authorId: userId });
    if (!deleted) return c.json({ error: "Not found or not author" }, 404);

    await recordActivity({
      entryId: row.entry.id,
      entryDate: date,
      action: "append.delete",
      targetType: "append",
      targetId: deleted.id,
      actorId: userId,
      actorTokenId: actorTokenId(c),
    });
    return c.body(null, 204);
  }
);

journalRoutes.get(
  "/entries/:date/appends",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", dateParam),
  async (c) => {
    const row = await getEntryByDate(c.req.valid("param").date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const appends = await listAppendsForEntry(row.entry.id);
    return c.json({ appends });
  }
);

// Metadata only — the rows carry no `content` (SHAN-461). Read a body from
// /entries/:date/versions/:num below, one version at a time.
journalRoutes.get(
  "/entries/:date/versions",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", dateParam),
  zValidator("query", versionsQuery),
  async (c) => {
    const row = await getEntryByDate(c.req.valid("param").date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const { limit, cursor } = c.req.valid("query");
    const versions = await listVersions(row.entry.id, { limit, cursor });
    // Full page means there is probably more, same heuristic as
    // entries/courses/matches. The extra check is exact rather than a guess:
    // versionNum is dense from 1, so a page ending at v1 is provably the last.
    const last = versions[versions.length - 1];
    const nextCursor =
      versions.length === limit && last && last.versionNum > 1 ? last.versionNum : null;
    return c.json({ versions, nextCursor });
  }
);

journalRoutes.get(
  "/entries/:date/versions/:num",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", versionNumParam),
  async (c) => {
    const { date, num } = c.req.valid("param");
    const row = await getEntryByDate(date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const version = await getVersion(row.entry.id, num);
    if (!version) return c.json({ error: "Version not found" }, 404);
    return c.json({ version });
  }
);

journalRoutes.post(
  "/entries/:date/revert",
  requireAuth,
  requireJournalMembership,
  requireScope("entries:write"),
  entriesWriteLimit,
  zValidator("param", dateParam),
  zValidator("json", revertBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date } = c.req.valid("param");
    const { target_version_num } = c.req.valid("json");

    const ifMatch = readIfMatch(c);
    if (!ifMatch) return c.json({ error: "If-Match header required" }, 428);
    const ifMatchNum = parseInt(ifMatch, 10);
    if (Number.isNaN(ifMatchNum)) return c.json({ error: "Invalid If-Match" }, 400);

    const row = await getEntryByDate(date);
    if (!row) return c.json({ error: "Not found" }, 404);
    if (row.entry.authorId !== userId) return c.json({ error: "Only the author can revert" }, 403);

    try {
      const v = await revertToVersion(row.entry.id, target_version_num, userId, ifMatchNum);
      // SHAN-770: the repo hands back the If-Match version unchanged when the
      // target's body is already current; nothing was written, so log nothing.
      if (v.versionNum === ifMatchNum) return c.json({ versionNum: v.versionNum, versionId: v.id });
      await recordActivity({
        entryId: row.entry.id,
        entryDate: date,
        action: "entry.revert",
        targetType: "entry",
        targetId: row.entry.id,
        actorId: userId,
        actorTokenId: actorTokenId(c),
        detail: { targetVersionNum: target_version_num, versionNum: v.versionNum },
      });
      return c.json({ versionNum: v.versionNum, versionId: v.id });
    } catch (err) {
      if (err instanceof VersionConflictError) {
        return c.json({ error: "Version conflict", currentVersionNum: err.currentVersionNum }, 409);
      }
      // SHAN-530: asking for a version number the entry does not have is a
      // 404-shaped client mistake, not an outage. Matches the blog handler.
      if (err instanceof VersionNotFoundError) {
        return c.json({ error: "Target version not found" }, 404);
      }
      throw err;
    }
  }
);

journalRoutes.get(
  "/entries/:date/neighbors",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", dateParam),
  async (c) => {
    const { date } = c.req.valid("param");
    const [prevRow] = await db
      .select({ date: journalEntries.date })
      .from(journalEntries)
      .where(and(lt(journalEntries.date, date), eq(journalEntries.status, "published")))
      .orderBy(desc(journalEntries.date))
      .limit(1);
    const [nextRow] = await db
      .select({ date: journalEntries.date })
      .from(journalEntries)
      .where(and(gt(journalEntries.date, date), eq(journalEntries.status, "published")))
      .orderBy(asc(journalEntries.date))
      .limit(1);
    return c.json({ prev: prevRow?.date ?? null, next: nextRow?.date ?? null });
  }
);

const suggestBody = z.object({
  // Looked up against journal_versions.version_num (int4), so the same bound
  // as revertBody applies — SHAN-529.
  base_version_num: int4Positive,
  proposed_content: z
    .string()
    .trim()
    .min(1)
    .max(MAX_MARKDOWN_BODY, { message: MAX_MARKDOWN_BODY_MESSAGE })
    .refine(noInFlightUpload, { message: IN_FLIGHT_UPLOAD_MESSAGE }),
});
// reason is optional audit metadata persisted to journal_suggestions.rejection_reason
// and surfaced in suggestion history. .trim() strips incidental padding; collapsing
// an empty/whitespace-only value to undefined keeps the column NULL ("no reason given")
// instead of storing blank "" or padded whitespace as noise — same whitespace-hardening
// intent as loans.description (SHAN-428) and trip-groups collaborative text (SHAN-427).
const rejectBody = z.object({
  reason: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .transform((v) => (v ? v : undefined)),
});
const suggestionListQuery = z.object({
  status: z.enum(["pending", "approved", "rejected", "withdrawn"]).optional(),
});

journalRoutes.post(
  "/entries/:date/suggestions",
  requireAuth,
  requireJournalMembership,
  requireScope("suggestions:write"),
  suggestionsWriteLimit,
  zValidator("param", dateParam),
  zValidator("json", suggestBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date } = c.req.valid("param");
    const { base_version_num, proposed_content } = c.req.valid("json");

    const row = await getEntryByDate(date);
    if (!row) return c.json({ error: "Entry not found" }, 404);
    if (row.entry.authorId === userId) return c.json({ error: "Authors edit directly, not via suggestions" }, 403);

    const baseVersion = await getVersion(row.entry.id, base_version_num);
    if (!baseVersion) return c.json({ error: "Base version not found" }, 404);
    // SHAN-771: a proposal identical to its base diffs to nothing, yet it
    // would still sit in the author's inbox and pending count until rejected.
    // proposed_content is already trimmed by the schema; older bodies may not be.
    if (proposed_content === baseVersion.content.trim()) {
      return c.json({ error: "Suggestion changes nothing: it matches the base version" }, 422);
    }

    const authorTimezone = await getUserTimezone(userId);
    const suggestion = await createSuggestion({
      entryId: row.entry.id,
      proposerId: userId,
      authorTimezone,
      baseVersionId: baseVersion.id,
      proposedContent: proposed_content,
    });
    await recordActivity({
      entryId: row.entry.id,
      entryDate: date,
      action: "suggestion.create",
      targetType: "suggestion",
      targetId: suggestion.id,
      actorId: userId,
      actorTokenId: actorTokenId(c),
      detail: { baseVersionNum: base_version_num },
    });
    return c.json({ suggestion }, 201);
  }
);

journalRoutes.get(
  "/entries/:date/suggestions",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", dateParam),
  zValidator("query", suggestionListQuery),
  async (c) => {
    const row = await getEntryByDate(c.req.valid("param").date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const list = await listSuggestionsForEntry(row.entry.id, c.req.valid("query").status);
    return c.json({ suggestions: list });
  }
);

journalRoutes.get("/suggestions/:id", optionalAuth, requireJournalMembership, zValidator("param", uuidParam), async (c) => {
  const row = await getSuggestion(c.req.valid("param").id);
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json({ suggestion: row });
});

/**
 * SHAN-530: shared reply for a suggestion that is no longer pending by the
 * time the write transaction reads it. `currentStatus` is null when the row
 * has vanished, which is the 404 the route's own existence check would have
 * given had it lost the race by a hair less.
 */
function notPendingResponse(c: Context, err: SuggestionNotPendingError) {
  if (err.currentStatus === null) return c.json({ error: "Not found" }, 404);
  return c.json(
    { error: "Suggestion is no longer pending", currentStatus: err.currentStatus },
    409
  );
}

journalRoutes.patch(
  "/suggestions/:id/approve",
  requireAuth,
  requireJournalMembership,
  requireScope("suggestions:write"),
  suggestionsWriteLimit,
  zValidator("param", uuidParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const id = c.req.valid("param").id;

    const s = await getSuggestion(id);
    if (!s) return c.json({ error: "Not found" }, 404);

    const ifMatch = readIfMatch(c);
    if (!ifMatch) return c.json({ error: "If-Match header required" }, 428);
    const ifMatchNum = parseInt(ifMatch, 10);
    if (Number.isNaN(ifMatchNum)) return c.json({ error: "Invalid If-Match" }, 400);

    // Verify caller is the author of the parent entry. `date` rides along for
    // the audit row so this stays a single query.
    const [entryRow] = await db
      .select({ authorId: journalEntries.authorId, date: journalEntries.date })
      .from(journalEntries)
      .where(eq(journalEntries.id, s.entryId))
      .limit(1);
    if (!entryRow || entryRow.authorId !== userId) return c.json({ error: "Only the entry author can approve" }, 403);

    try {
      const v = await approveSuggestion(id, userId, ifMatchNum);
      await recordActivity({
        entryId: s.entryId,
        entryDate: entryRow.date,
        action: "suggestion.approve",
        targetType: "suggestion",
        targetId: id,
        actorId: userId,
        actorTokenId: actorTokenId(c),
        detail: { versionNum: v.versionNum },
      });
      return c.json({ versionNum: v.versionNum, versionId: v.id });
    } catch (err) {
      if (err instanceof VersionConflictError) {
        return c.json({ error: "Version conflict", currentVersionNum: err.currentVersionNum }, 409);
      }
      // SHAN-530: someone decided the suggestion between the read above and
      // the transaction below it. A decided suggestion is a 409; one that has
      // vanished entirely is a 404, same as the `!s` check above.
      if (err instanceof SuggestionNotPendingError) return notPendingResponse(c, err);
      throw err;
    }
  }
);

journalRoutes.patch(
  "/suggestions/:id/reject",
  requireAuth,
  requireJournalMembership,
  requireScope("suggestions:write"),
  suggestionsWriteLimit,
  zValidator("param", uuidParam),
  zValidator("json", rejectBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const id = c.req.valid("param").id;
    const s = await getSuggestion(id);
    if (!s) return c.json({ error: "Not found" }, 404);

    const [entryRow] = await db
      .select({ authorId: journalEntries.authorId, date: journalEntries.date })
      .from(journalEntries)
      .where(eq(journalEntries.id, s.entryId))
      .limit(1);
    if (!entryRow || entryRow.authorId !== userId) return c.json({ error: "Only the entry author can reject" }, 403);

    const reason = c.req.valid("json").reason;
    let updated;
    try {
      updated = await rejectSuggestion(id, userId, reason);
    } catch (err) {
      // SHAN-530: same race as approve. This path had no catch at all, so a
      // double-click on Reject answered 500.
      if (err instanceof SuggestionNotPendingError) return notPendingResponse(c, err);
      throw err;
    }
    await recordActivity({
      entryId: s.entryId,
      entryDate: entryRow.date,
      action: "suggestion.reject",
      targetType: "suggestion",
      targetId: id,
      actorId: userId,
      actorTokenId: actorTokenId(c),
      detail: reason ? { reason } : null,
    });
    return c.json({ suggestion: { ...updated, status: "rejected" } });
  }
);

journalRoutes.patch(
  "/suggestions/:id/withdraw",
  requireAuth,
  requireJournalMembership,
  requireScope("suggestions:write"),
  suggestionsWriteLimit,
  zValidator("param", uuidParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const id = c.req.valid("param").id;

    // SHAN-536: this handler used to be one `try` with a bare `catch` returning
    // 403 "Cannot withdraw", so an unknown id, someone else's suggestion, an
    // already-decided one, a dropped connection and a failure in the post-commit
    // date lookup below all came back identical — and the infrastructure ones
    // never reached the global handler to be logged. Read first and answer each
    // case the way approve and reject do.
    const s = await getSuggestion(id);
    if (!s) return c.json({ error: "Not found" }, 404);
    if (s.proposerId !== userId) return c.json({ error: "Only the proposer can withdraw" }, 403);

    let updated;
    try {
      updated = await withdrawSuggestion(id, userId);
    } catch (err) {
      // The author decided it between the read above and the transaction.
      if (err instanceof SuggestionNotPendingError) return notPendingResponse(c, err);
      throw err;
    }
    // Outside the try on purpose, matching reject. recordActivity swallows its
    // own failures, but this date lookup is a live query: under the old bare
    // catch a dropped connection here answered 403 "Cannot withdraw" for a row
    // that was already withdrawn, which is the one wrong answer a client cannot
    // recover from by retrying.
    const entryDate = await entryDateById(updated.entryId);
    if (entryDate) {
      await recordActivity({
        entryId: updated.entryId,
        entryDate,
        action: "suggestion.withdraw",
        targetType: "suggestion",
        targetId: id,
        actorId: userId,
        actorTokenId: actorTokenId(c),
      });
    }
    return c.json({ suggestion: { ...updated, status: "withdrawn" } });
  }
);

// Cursor keys on the last row's createdAt plus its id (SHAN-513), not on an
// isoDate — unlike the entries cursor, SHAN-373.
const activityQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: keysetCursorParam.optional(),
});

// SHAN-483: the transparency half of the ticket. Membership-gated like every
// other journal read (SHAN-475) rather than world-public — a world-readable
// feed would hand entry dates and member names back to non-members and undo
// the invite-only gate. Within the journal it is fully transparent: every
// member sees every member's actions, not just their own.
//
// Rows carry metadata only, never content bodies.
journalRoutes.get(
  "/activity",
  optionalAuth,
  requireJournalMembership,
  zValidator("query", activityQuery),
  async (c) => {
    const { limit, cursor } = c.req.valid("query");
    const rows = await listActivity({ limit, cursor });
    const last = rows[rows.length - 1];
    const nextCursor =
      rows.length === limit && last ? encodeKeysetCursor(last.createdAt, last.id) : null;
    return c.json({ activity: rows, nextCursor });
  }
);

journalRoutes.get(
  "/entries/:date/activity",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", dateParam),
  zValidator("query", activityQuery),
  async (c) => {
    const row = await getEntryByDate(c.req.valid("param").date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const { limit, cursor } = c.req.valid("query");
    const rows = await listActivityForEntry(row.entry.id, { limit, cursor });
    const last = rows[rows.length - 1];
    const nextCursor =
      rows.length === limit && last ? encodeKeysetCursor(last.createdAt, last.id) : null;
    return c.json({ activity: rows, nextCursor });
  }
);

journalRoutes.get("/inbox", requireAuth, requireJournalMembership, async (c) => {
  const userId = c.get("userId") as string;
  const items = await inboxFor(userId);
  return c.json({ items });
});

const commentBody = z.object({
  content: z
    .string()
    .trim()
    .min(1)
    .max(10_000)
    .refine(noInFlightUpload, { message: IN_FLIGHT_UPLOAD_MESSAGE }),
  parent_comment_id: uuidId().optional(),
  // SHAN-577: pins a top-level comment to text on the page as an inline note.
  // `quote` is required and non-blank; the context strings may be empty (a
  // note on the first or last words of a part has nothing on one side).
  // SHAN-578: the client cuts the context at 64 UTF-16 units, which can split
  // an emoji, and a lone surrogate makes the jsonb insert 500. Dropping it
  // leaves context that still matches the rendered text.
  anchor: z
    .object({
      target: z.union([z.literal("entry"), uuidId()]),
      quote: z.string().transform(dropLoneSurrogates).pipe(z.string().trim().min(1).max(1000)),
      prefix: z.string().max(64).default("").transform(dropLoneSurrogates),
      suffix: z.string().max(64).default("").transform(dropLoneSurrogates),
    })
    .strict()
    .optional(),
  // SHAN-596: {kind: "ai", provider, model} on an Explain answer saved as a
  // note. Only meaningful on a note, so only accepted with an anchor.
  meta: noteMetaSchema.optional(),
});
const commentEditBody = z.object({
  content: z
    .string()
    .trim()
    .min(1)
    .max(10_000)
    .refine(noInFlightUpload, { message: IN_FLIGHT_UPLOAD_MESSAGE }),
});

journalRoutes.get(
  "/entries/:date/comments",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", dateParam),
  async (c) => {
    const row = await getEntryByDate(c.req.valid("param").date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const comments = await listCommentsForEntry(row.entry.id, c.get("userId"));
    return c.json({ comments });
  }
);

journalRoutes.post(
  "/entries/:date/comments",
  requireAuth,
  requireJournalMembership,
  requireScope("comments:write"),
  commentsWriteLimit,
  noteCardLimit,
  zValidator("param", dateParam),
  zValidator("json", commentBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { date } = c.req.valid("param");
    const row = await getEntryByDate(date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const { content, parent_comment_id, anchor, meta } = c.req.valid("json");
    // SHAN-574: threads are one level deep and the UI only draws replies
    // under a top-level comment on the same entry; anything else is a 201
    // for a comment nobody can see.
    if (parent_comment_id) {
      const parent = await getComment(parent_comment_id);
      if (!parent || parent.entryId !== row.entry.id || parent.parentCommentId !== null) {
        return c.json({ error: "parent_comment_id must be a top-level comment on this entry" }, 400);
      }
    }
    if (meta && !anchor) {
      return c.json({ error: "meta is only allowed on a note (a comment with an anchor)" }, 400);
    }
    if (anchor) {
      // SHAN-577: a reply belongs to its note's thread and is drawn there; an
      // anchor on one would be a second pin nothing renders.
      if (parent_comment_id) {
        return c.json({ error: "anchor is only allowed on a top-level comment" }, 400);
      }
      if (anchor.target !== "entry") {
        const append = await getAppend(anchor.target);
        if (!append || append.entryId !== row.entry.id || append.deletedAt) {
          return c.json({ error: "anchor.target must be \"entry\" or an append on this entry" }, 400);
        }
      }
    }
    const authorTimezone = await getUserTimezone(userId);
    const comment = await createComment({
      entryId: row.entry.id,
      authorId: userId,
      authorTimezone,
      content,
      parentCommentId: parent_comment_id,
      anchor: anchor ?? null,
      meta: meta ?? null,
    });
    // SHAN-596: a new note (typed or explained) also becomes a knowledge card,
    // unless the author turned that off. Replies stay in the discussion.
    if (anchor) queueNoteForKnowledge({ userId, quote: anchor.quote, content, app: "journal" });
    await recordActivity({
      entryId: row.entry.id,
      entryDate: date,
      action: "comment.create",
      targetType: "comment",
      targetId: comment.id,
      actorId: userId,
      actorTokenId: actorTokenId(c),
      detail: parent_comment_id
        ? { parentCommentId: parent_comment_id }
        : anchor
          ? { anchorTarget: anchor.target, quote: dropLoneSurrogates(anchor.quote.slice(0, 200)) }
          : null,
    });
    return c.json({ comment }, 201);
  }
);

journalRoutes.patch(
  "/comments/:id",
  requireAuth,
  requireJournalMembership,
  requireScope("comments:write"),
  commentsWriteLimit,
  zValidator("param", uuidParam),
  zValidator("json", commentEditBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const commentId = c.req.valid("param").id;
    const { content } = c.req.valid("json");
    // SHAN-747: a save that changes nothing is a 200 with no comment.update
    // row; the repo keeps the old editedAt, so no "edited" tag either.
    const before = await getComment(commentId);
    const updated = await updateCommentRepo(commentId, userId, content);
    if (!updated) return c.json({ error: "Not found or not author" }, 404);
    if (before?.content === content) return c.json({ comment: updated });
    const entryDate = await entryDateById(updated.entryId);
    if (entryDate) {
      await recordActivity({
        entryId: updated.entryId,
        entryDate,
        action: "comment.update",
        targetType: "comment",
        targetId: updated.id,
        actorId: userId,
        actorTokenId: actorTokenId(c),
      });
    }
    return c.json({ comment: updated });
  }
);

journalRoutes.delete(
  "/comments/:id",
  requireAuth,
  requireJournalMembership,
  requireScope("comments:write"),
  commentsWriteLimit,
  zValidator("param", uuidParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const commentId = c.req.valid("param").id;
    // Comments are hard-deleted, so read the row first or the audit trail
    // loses which entry it belonged to.
    const existing = await getComment(commentId);
    const ok = await deleteCommentRepo(commentId, userId);
    if (!ok) return c.json({ error: "Not found or not authorized" }, 404);
    const entryDate = existing ? await entryDateById(existing.entryId) : null;
    if (existing && entryDate) {
      await recordActivity({
        entryId: existing.entryId,
        entryDate,
        action: "comment.delete",
        targetType: "comment",
        targetId: commentId,
        actorId: userId,
        actorTokenId: actorTokenId(c),
        // The entry author can delete someone else's comment; recording whose
        // it was is the point of an audit trail for a moderation action.
        detail: { commentAuthorId: existing.authorId },
      });
    }
    return c.body(null, 204);
  }
);

const reactionBody = z.object({ emoji: z.string().max(32) });

journalRoutes.post(
  "/entries/:date/reactions",
  requireAuth,
  requireJournalMembership,
  requireScope("reactions:write"),
  reactionsWriteLimit,
  zValidator("param", dateParam),
  zValidator("json", reactionBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { emoji } = c.req.valid("json");
    if (!isAllowedEmoji(emoji)) return c.json({ error: "Invalid emoji" }, 400);
    const row = await getEntryByDate(c.req.valid("param").date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const result = await toggleEntryReaction(userId, row.entry.id, emoji);
    if (!result) return c.json({ error: "Not found" }, 404);
    return c.json({ result });
  }
);

journalRoutes.post(
  "/comments/:id/reactions",
  requireAuth,
  requireJournalMembership,
  requireScope("reactions:write"),
  reactionsWriteLimit,
  zValidator("param", uuidParam),
  zValidator("json", reactionBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { emoji } = c.req.valid("json");
    if (!isAllowedEmoji(emoji)) return c.json({ error: "Invalid emoji" }, 400);
    const commentId = c.req.valid("param").id;
    const comment = await getComment(commentId);
    if (!comment) return c.json({ error: "Not found" }, 404);
    const result = await toggleCommentReaction(userId, commentId, emoji);
    if (!result) return c.json({ error: "Not found" }, 404);
    return c.json({ result });
  }
);

journalRoutes.get(
  "/entries/:date/reactions",
  optionalAuth,
  requireJournalMembership,
  zValidator("param", dateParam),
  async (c) => {
    const userId = c.get("userId") as string | null;
    const row = await getEntryByDate(c.req.valid("param").date);
    if (!row) return c.json({ error: "Not found" }, 404);
    const summary = await summarizeEntryReactions(row.entry.id);
    const mine = userId ? (await listMyReactionsForEntry(row.entry.id, userId)).map((r) => r.emoji) : [];
    return c.json({ summary, mine });
  }
);

journalRoutes.get("/comments/:id/reactions", optionalAuth, requireJournalMembership, zValidator("param", uuidParam), async (c) => {
  const userId = c.get("userId") as string | null;
  const commentId = c.req.valid("param").id;
  const comment = await getComment(commentId);
  if (!comment) return c.json({ error: "Not found" }, 404);
  const summary = await summarizeCommentReactions(commentId);
  const mine = userId ? (await listMyReactionsForComment(commentId, userId)).map((r) => r.emoji) : [];
  return c.json({ summary, mine });
});

// ---------------------------------------------------------------------------
// Inline images for the markdown editor (paste-to-upload).
//
// POST /api/journal/images — multipart/form-data, field `file`, 5MB cap.
//   The canonical MIME is derived from server-side magic-byte sniffing, not
//   from the client-supplied Content-Type, because (a) startsWith("image/")
//   accepted image/svg+xml which is an XSS vector when the URL is opened
//   directly, and (b) any client can spoof file.type. Allowlist:
//   png/jpeg/gif/webp.
//   A PAT needs one of the scopes that write markdown somewhere an image can
//   be embedded (SHAN-603). Before that any member's PAT could upload,
//   reactions-only and scopeless ones included, and these bytes are public
//   and can never be deleted.
// GET /api/journal/images/:id — streams the raw bytes with the stored mime
//   type. Deliberately NOT behind requireJournalMembership even though the
//   journal is invite-only (SHAN-475): an <img> tag sends no Authorization
//   header, so gating it would break every inline image for members too. The
//   id is an unguessable uuid, so an image URL is a capability — documented as
//   such in /docs/images-api.
//   Immutable cache because the URL is content-addressed by uuid.
//   X-Content-Type-Options: nosniff prevents browsers from disagreeing with
//   the stored type if it ever drifts.
// ---------------------------------------------------------------------------
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_DAILY_LIMIT = 100;
const IMAGE_WINDOW_MS = 24 * 60 * 60 * 1000;

journalRoutes.post(
  "/images",
  requireAuth,
  requireAnyScope("entries:write", "suggestions:write", "comments:write", "knowledge:write"),
  requireJournalMembership,
  async (c) => {
    const userId = c.get("userId") as string;
    const contentType = c.req.header("Content-Type") ?? "";
    if (!contentType.includes("multipart/form-data")) {
      return c.json({ error: "Expected multipart/form-data with a 'file' field" }, 400);
    }
    const form = await readForm(c);
    if (!form) return c.json(UNREADABLE_FORM, 400);
    const file = form.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "Missing 'file' in multipart upload" }, 400);
    }
    if (file.size === 0) {
      return c.json({ error: "Empty file" }, 400);
    }
    if (file.size > IMAGE_MAX_BYTES) {
      return c.json({ error: "Image too large (max 5MB)" }, 413);
    }
    const now = new Date();
    const windowStart = new Date(now.getTime() - IMAGE_WINDOW_MS);
    const { count, oldestCreatedAt } = await countUploadsInWindow(userId, windowStart);
    if (count >= IMAGE_DAILY_LIMIT) {
      // Honest Retry-After: when the oldest row exits the trailing window, the
      // count drops by one and the next upload succeeds. Min 1s so we never
      // emit Retry-After: 0 (which some clients treat as "retry immediately").
      const expiresAtMs = oldestCreatedAt
        ? new Date(oldestCreatedAt).getTime() + IMAGE_WINDOW_MS
        : now.getTime() + IMAGE_WINDOW_MS;
      const retryAfter = Math.max(1, Math.ceil((expiresAtMs - now.getTime()) / 1000));
      return c.json(
        { error: `Upload quota exceeded (${IMAGE_DAILY_LIMIT}/24h). Try again later.` },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const sniffedMime = sniffImageMime(buffer);
    if (!sniffedMime) {
      return c.json({ error: "Unsupported image type — png/jpeg/gif/webp only" }, 415);
    }
    const { id } = await insertImage({ uploadedBy: userId, mimeType: sniffedMime, data: buffer });
    return c.json({ id, url: `/api/journal/images/${id}` }, 201);
  },
);

journalRoutes.get("/images/:id", zValidator("param", uuidParam), async (c) => {
  const { id } = c.req.valid("param");
  const row = await getImageById(id);
  if (!row) return c.json({ error: "Not found" }, 404);
  return new Response(new Uint8Array(row.data), {
    status: 200,
    headers: {
      "Content-Type": row.mimeType,
      "Content-Length": String(row.byteSize),
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
});
