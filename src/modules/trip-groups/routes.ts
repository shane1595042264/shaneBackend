import { Hono } from "hono";
import { zValidator } from "@/modules/shared/zod-validator";
import { z } from "zod";
import { requireAuth, requireBrowserSession } from "@/modules/auth/middleware";
import { createPaidRateLimit } from "@/modules/shared/rate-limit";
import { PaidBudgetError } from "@/modules/shared/paid-budget";
import { createWithinCap, uploadWithinCap } from "./storage-caps";
import {
  createTripGroup,
  listGroupsForUser,
  getGroupDetail,
  getGroupBySlug,
  isMember,
  addMember,
  createIdea,
  getIdeaById,
  deleteIdeaById,
  saveItinerary,
  saveItineraryMerged,
  clearItinerary,
  createSuggestion,
  listSuggestions,
  getSuggestionById,
  resolveSuggestion,
  approveSuggestion,
  type ItinerarySuggestion,
} from "./repo";
import {
  consolidateItinerary,
  itinerarySchema,
  computeChangedDays,
  mergeSuggestedItinerary,
} from "./consolidator";
import {
  insertUserPhoto,
  insertUnsplashPhoto,
  listPhotos,
  getPhotoMeta,
  getPhotoBytes,
  deletePhotoById,
  type TripGroupPhotoMeta,
} from "./photos-repo";
import { searchUnsplashPhoto } from "./unsplash";
import { autoFillLocationPhotos } from "./photos-fill";
import {
  buildEventsFromItinerary,
  deletePreviousExport,
  insertEvents,
} from "./calendar-export";
import { getAccessTokenForUser } from "@/modules/integrations/calendar-connect";
import { users } from "@/db/schema";
import { db } from "@/db/client";
import { eq } from "drizzle-orm";
import { sniffImageMime } from "@/modules/shared/image-validate";
import { int4Positive, uuidId } from "@/modules/shared/validators";
import { readForm, UNREADABLE_FORM } from "@/modules/shared/read-body";
import {
  createNote,
  listNotes,
  getNoteById,
  deleteNoteById,
  createSection,
  listSections,
  getSectionById,
  updateSection,
  applySectionItemDelta,
  deleteSectionById,
  getUserName,
  type TripGroupNote,
  type TripGroupSection,
} from "./notes-sections-repo";
import { attributeItems, isItemDelta, MAX_SECTION_ITEMS } from "./section-items";

type AuthEnv = { Variables: { userId: string } };

/**
 * Trip-Groups routes — Phase 1 of SHAN-266.
 *
 * All endpoints require a browser JWT; PATs get 403 whatever their scopes
 * (SHAN-567: requireAuth alone let every PAT through). The user must be
 * a member of the group to read its detail or post an idea. Joining
 * takes the group's invite code, which only its members are shown: the slug
 * is the title in lower case, so knowing it proves nothing.
 */
export const tripGroupsRoutes = new Hono<AuthEnv>();

const photoIdOnlyParam = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  photoId: uuidId(),
});

// Raw photo bytes — registered BEFORE the auth middleware on purpose:
// <img> tags can't carry Authorization headers, so this is public and
// uuid-addressed, exactly like GET /api/journal/images/:id (SHAN-275).
tripGroupsRoutes.get(
  "/:slug/itinerary/photos/:photoId/raw",
  zValidator("param", photoIdOnlyParam),
  async (c) => {
    const { photoId } = c.req.valid("param");
    const row = await getPhotoBytes(photoId);
    if (!row?.data || !row.mimeType) return c.json({ error: "Not found" }, 404);
    return new Response(new Uint8Array(row.data), {
      status: 200,
      headers: {
        "Content-Type": row.mimeType,
        "Content-Length": String(row.byteSize ?? row.data.byteLength),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
      },
    });
  },
);

tripGroupsRoutes.use("*", requireAuth, requireBrowserSession("Trip groups"));

// Consolidating is a model call. The other three can search Unsplash, on the
// site owner's key, for days with no photo.
const consolidateLimit = createPaidRateLimit({ bucket: "trip-consolidate", limitPerMinute: 5, limitPerDay: 30 });
const photoSearchLimit = createPaidRateLimit({ bucket: "trip-photo-search", limitPerMinute: 30, limitPerDay: 300 });

const slugParam = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
});

const ideaIdParam = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  ideaId: uuidId(),
});

/**
 * What a member shares to let someone in: the group's own id, a random uuid.
 * Keep it out of every answer a non-member can read.
 */
function inviteCodeOf(group: { id: string }): string {
  return group.id;
}

const createGroupBody = z.object({
  title: z.string().min(1).max(200),
});

const createIdeaBody = z.object({
  body: z.string().min(1).max(4000),
});

tripGroupsRoutes.post("/", zValidator("json", createGroupBody), async (c) => {
  const userId = c.get("userId");
  const { title } = c.req.valid("json");
  const group = await createWithinCap(userId, () => createTripGroup({ ownerId: userId, title: title.trim() }));
  return c.json(
    {
      group: {
        id: group.id,
        slug: group.slug,
        title: group.title,
        inviteCode: inviteCodeOf(group),
        createdAt: group.createdAt.toISOString(),
        updatedAt: group.updatedAt.toISOString(),
      },
    },
    201,
  );
});

tripGroupsRoutes.get("/", async (c) => {
  const userId = c.get("userId");
  const groups = await listGroupsForUser(userId);
  return c.json({
    groups: groups.map((g) => ({
      id: g.id,
      slug: g.slug,
      title: g.title,
      ownerId: g.ownerId,
      isOwner: g.ownerId === userId,
      memberCount: g.memberCount,
      ideaCount: g.ideaCount,
      createdAt: g.createdAt.toISOString(),
      updatedAt: g.updatedAt.toISOString(),
    })),
  });
});

tripGroupsRoutes.get("/:slug", zValidator("param", slugParam), async (c) => {
  const userId = c.get("userId");
  const { slug } = c.req.valid("param");
  const detail = await getGroupDetail(slug);
  if (!detail) return c.json({ error: "Not found" }, 404);
  const userIsMember = detail.members.some((m) => m.userId === userId);
  if (!userIsMember) return c.json({ error: "Not a member of this group" }, 403);

  return c.json({
    group: {
      id: detail.id,
      slug: detail.slug,
      title: detail.title,
      ownerId: detail.ownerId,
      isOwner: detail.ownerId === userId,
      inviteCode: inviteCodeOf(detail),
      createdAt: detail.createdAt.toISOString(),
      updatedAt: detail.updatedAt.toISOString(),
      itinerary: detail.itinerary ?? null,
      itineraryGeneratedAt: detail.itineraryGeneratedAt?.toISOString() ?? null,
      members: detail.members.map((m) => ({
        userId: m.userId,
        name: m.name,
        role: m.role,
        joinedAt: m.joinedAt.toISOString(),
      })),
      ideas: detail.ideas.map((i) => ({
        id: i.id,
        authorId: i.authorId,
        authorName: i.authorName,
        body: i.body,
        createdAt: i.createdAt.toISOString(),
      })),
    },
  });
});

const joinBody = z.object({ inviteCode: z.string().max(100).optional() });

// Everyone who cannot join gets the same answer, so this route does not say
// which slugs exist.
tripGroupsRoutes.post("/:slug/join", zValidator("param", slugParam), zValidator("json", joinBody), async (c) => {
  const userId = c.get("userId");
  const { slug } = c.req.valid("param");
  const { inviteCode } = c.req.valid("json");
  const group = await getGroupBySlug(slug);
  const invited = !!group && inviteCode?.trim().toLowerCase() === inviteCodeOf(group);
  if (!group || (!invited && !(await isMember(group.id, userId)))) {
    return c.json({ error: "You need this group's invite link to join. Ask a member to send it to you." }, 403);
  }
  const added = await addMember(group.id, userId);
  return c.json({
    joined: added,
    alreadyMember: !added,
    group: {
      id: group.id,
      slug: group.slug,
      title: group.title,
    },
  });
});

tripGroupsRoutes.post(
  "/:slug/ideas",
  zValidator("param", slugParam),
  zValidator("json", createIdeaBody),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const { body } = c.req.valid("json");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (!(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    const idea = await createIdea({ groupId: group.id, authorId: userId, body: body.trim() });
    return c.json(
      {
        idea: {
          id: idea.id,
          authorId: idea.authorId,
          authorName: idea.authorName,
          body: idea.body,
          createdAt: idea.createdAt.toISOString(),
        },
      },
      201,
    );
  },
);

function suggestionJson(s: ItinerarySuggestion) {
  return {
    id: s.id,
    authorId: s.authorId,
    authorName: s.authorName,
    itinerary: s.itinerary,
    changedDays: s.changedDays,
    note: s.note,
    status: s.status,
    createdAt: s.createdAt.toISOString(),
    resolvedAt: s.resolvedAt?.toISOString() ?? null,
  };
}

/**
 * Consolidate the group's idea inbox into a structured itinerary via the
 * LLM (SHAN-272 Phase 3, member path SHAN-273 Phase 4). The owner's
 * result is written directly to the group; a non-owner member's result
 * lands as a pending suggestion awaiting owner approval.
 */
tripGroupsRoutes.post(
  "/:slug/itinerary/consolidate",
  consolidateLimit,
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const detail = await getGroupDetail(slug);
    if (!detail) return c.json({ error: "Not found" }, 404);
    const isOwner = detail.ownerId === userId;
    if (!isOwner && !detail.members.some((m) => m.userId === userId)) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    if (detail.ideas.length === 0) {
      return c.json({ error: "Post at least one idea before consolidating" }, 400);
    }

    // A previously stored itinerary is passed back to the LLM as the base
    // so re-consolidation refines instead of starting over. Stored JSON is
    // re-validated here — if a future phase changes the shape, the old blob
    // silently degrades to "no base" instead of corrupting the prompt.
    const existing = itinerarySchema.safeParse(detail.itinerary);
    const base = existing.success ? existing.data : null;

    try {
      const { itinerary, modelUsed } = await consolidateItinerary({
        groupTitle: detail.title,
        ideas: detail.ideas.map((i) => ({ authorName: i.authorName, body: i.body })),
        existingItinerary: base,
      });

      if (isOwner) {
        // SHAN-568: the LLM call takes seconds, and an approve or manual edit
        // can land meanwhile. Overwriting with the result reverted them, so
        // only the days (and summary) the model changed from `base` are
        // merged onto the itinerary as stored now, under a row lock.
        const changedDays = computeChangedDays(base, itinerary);
        const summaryChanged = base?.summary !== itinerary.summary;
        const result = await saveItineraryMerged(detail.id, (stored) => {
          const current = itinerarySchema.safeParse(stored);
          return mergeSuggestedItinerary(
            current.success ? current.data : null,
            itinerary,
            changedDays,
            summaryChanged,
          );
        });
        if (result === "invalid") {
          return c.json(
            { error: "Applying this consolidation to the current itinerary would leave it invalid" },
            409,
          );
        }
        // Best-effort auto photo fill (SHAN-280) — never fails the write.
        await autoFillLocationPhotos(detail.id, result.itinerary).catch(() => {});
        return c.json({
          itinerary: result.itinerary,
          itineraryGeneratedAt: result.itineraryGeneratedAt.toISOString(),
          modelUsed,
        });
      }

      const changedDays = computeChangedDays(base, itinerary);
      const summaryChanged = base?.summary !== itinerary.summary;
      // SHAN-745: a draft identical to the base would approve to nothing.
      if (changedDays.length === 0 && !summaryChanged) {
        return c.json({ suggestion: null, unchanged: true, modelUsed });
      }
      const suggestion = await createSuggestion({
        groupId: detail.id,
        authorId: userId,
        itinerary,
        changedDays,
        summaryChanged,
        note: null,
      });
      return c.json({ suggestion: suggestionJson(suggestion), modelUsed }, 201);
    } catch (err) {
      if (err instanceof PaidBudgetError) throw err;
      const message = (err as Error).message;
      console.error("[trip-groups] consolidate error:", message, (err as Error).stack);
      // Same contract as knowledge/routes.ts: 502 = upstream LLM trouble
      // (chain exhausted or bad output), retryable; 500 = our bug. Never leak
      // the raw err.message — it can carry Postgres/driver internals or raw
      // Anthropic API error bodies (SHAN-343/344/353).
      if (message.includes("All LLM providers failed") || message.startsWith("AI ")) {
        return c.json(
          { error: "Language model providers are temporarily unavailable. Please retry." },
          502,
        );
      }
      return c.json({ error: "Failed to consolidate itinerary" }, 500);
    }
  },
);

/**
 * Export the itinerary into the caller's connected Google Calendar
 * (SHAN-278). Member-gated. 409 calendar_not_connected drives the
 * frontend's connect-first popup. Re-export wipes the previous batch
 * (events tagged shaneTripGroup=<groupId>) before inserting.
 */
tripGroupsRoutes.post(
  "/:slug/itinerary/export-calendar",
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (group.ownerId !== userId && !(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    const itin = itinerarySchema.safeParse(group.itinerary);
    if (!itin.success) {
      return c.json({ error: "No itinerary yet — consolidate first" }, 400);
    }

    const accessToken = await getAccessTokenForUser(userId).catch((err) => {
      throw err;
    });
    if (!accessToken) {
      return c.json({ error: "calendar_not_connected" }, 409);
    }

    const [u] = await db
      .select({ timezone: users.timezone })
      .from(users)
      .where(eq(users.id, userId));
    const timeZone = u?.timezone ?? "America/Chicago";

    const { events, skippedDays } = buildEventsFromItinerary(
      group.title,
      group.id,
      itin.data,
      timeZone,
    );
    if (events.length === 0) {
      return c.json(
        { error: "No days carry dates yet — add dates to the itinerary first" },
        400,
      );
    }

    try {
      const deleted = await deletePreviousExport(accessToken, group.id);
      const created = await insertEvents(accessToken, events);
      return c.json({ created, deletedPrevious: deleted, skippedDays });
    } catch (err) {
      // Never leak the raw err.message — Google Calendar API failures carry
      // OAuth/token internals and raw upstream error bodies (SHAN-353). Log
      // the detail server-side, return a generic retryable 502.
      console.error("[trip-groups] calendar export error:", (err as Error).message, (err as Error).stack);
      return c.json({ error: "Calendar export failed. Please retry." }, 502);
    }
  },
);

/**
 * Reset the itinerary (SHAN-286). Owner-only. Re-consolidation upserts on
 * purpose (the stored draft is the LLM base); reset is the escape hatch
 * when the inbox was cleaned and the next draft should start from zero.
 */
tripGroupsRoutes.delete(
  "/:slug/itinerary",
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (group.ownerId !== userId) {
      return c.json({ error: "Only the group owner can reset the itinerary" }, 403);
    }
    await clearItinerary(group.id);
    return c.json({ itinerary: null, itineraryGeneratedAt: null });
  },
);

const putItineraryBody = z.object({
  itinerary: itinerarySchema,
  // SHAN-565: the itinerary the edit started from (null = there was none).
  base: itinerarySchema.nullable().optional(),
});

/**
 * Manual itinerary edit (SHAN-276, Phase 6). Same write semantics as
 * consolidate: the owner writes directly; a non-owner member's edit lands
 * as a pending suggestion with server-computed changedDays.
 *
 * SHAN-565: browsers send the whole itinerary as their tab loaded it, so
 * with no base every day the tab never touched was written back stale. When
 * `base` is sent, the edit is only what changed from base to `itinerary`:
 * the owner's changed days (and summary) are merged onto the stored
 * itinerary under a row lock, and a member's suggestion records changedDays
 * against base, so approving it applies only what the member touched.
 * Without base the body is still taken as the whole itinerary.
 */
tripGroupsRoutes.put(
  "/:slug/itinerary",
  photoSearchLimit,
  zValidator("param", slugParam),
  zValidator("json", putItineraryBody),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const { itinerary, base: sentBase } = c.req.valid("json");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    const isOwner = group.ownerId === userId;
    if (!isOwner && !(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }

    if (isOwner && sentBase !== undefined) {
      const changedDays = computeChangedDays(sentBase, itinerary);
      const summaryChanged = sentBase?.summary !== itinerary.summary;
      // SHAN-776: a Save with nothing edited would re-stamp the itinerary as
      // generated just now and re-run the photo fill. Same rule as SHAN-745.
      const storedNow = itinerarySchema.safeParse(group.itinerary);
      if (changedDays.length === 0 && !summaryChanged && storedNow.success && group.itineraryGeneratedAt) {
        return c.json({
          itinerary: storedNow.data,
          itineraryGeneratedAt: group.itineraryGeneratedAt.toISOString(),
          unchanged: true,
        });
      }
      const result = await saveItineraryMerged(group.id, (stored) => {
        const current = itinerarySchema.safeParse(stored);
        return mergeSuggestedItinerary(
          current.success ? current.data : null,
          itinerary,
          changedDays,
          summaryChanged,
        );
      });
      if (result === "invalid") {
        return c.json(
          { error: "Applying this edit to the current itinerary would leave it invalid" },
          409,
        );
      }
      await autoFillLocationPhotos(group.id, result.itinerary).catch(() => {});
      return c.json({
        itinerary: result.itinerary,
        itineraryGeneratedAt: result.itineraryGeneratedAt.toISOString(),
      });
    }

    if (isOwner) {
      const { itineraryGeneratedAt, unchanged } = await saveItinerary(group.id, itinerary);
      if (unchanged) {
        return c.json({ itinerary, itineraryGeneratedAt: itineraryGeneratedAt.toISOString(), unchanged: true });
      }
      await autoFillLocationPhotos(group.id, itinerary).catch(() => {});
      return c.json({ itinerary, itineraryGeneratedAt: itineraryGeneratedAt.toISOString() });
    }

    let base = sentBase;
    if (base === undefined) {
      const parsedBase = itinerarySchema.safeParse(group.itinerary);
      base = parsedBase.success ? parsedBase.data : null;
    }
    const changedDays = computeChangedDays(base, itinerary);
    const summaryChanged = base?.summary !== itinerary.summary;
    // SHAN-745: a Save with nothing edited would queue an empty suggestion
    // for the owner to triage.
    if (changedDays.length === 0 && !summaryChanged) {
      return c.json({ suggestion: null, unchanged: true });
    }
    const suggestion = await createSuggestion({
      groupId: group.id,
      authorId: userId,
      itinerary,
      changedDays,
      summaryChanged,
      note: "Manual edit",
    });
    return c.json({ suggestion: suggestionJson(suggestion) }, 201);
  },
);

/**
 * List itinerary suggestions for the group (SHAN-273). Member-gated.
 * Each pending suggestion carries conflictsWith: ids of OTHER pending
 * suggestions whose changedDays intersect — both are competing to edit
 * the same day(s), so approving one likely invalidates the other.
 */
tripGroupsRoutes.get(
  "/:slug/itinerary/suggestions",
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (!(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    const suggestions = await listSuggestions(group.id);
    const pending = suggestions.filter((s) => s.status === "pending");
    const conflicts = new Map<string, string[]>();
    for (const a of pending) {
      conflicts.set(
        a.id,
        pending
          .filter((b) => b.id !== a.id && b.changedDays.some((d) => a.changedDays.includes(d)))
          .map((b) => b.id),
      );
    }
    return c.json({
      suggestions: suggestions.map((s) => ({
        ...suggestionJson(s),
        conflictsWith: conflicts.get(s.id) ?? [],
      })),
    });
  },
);

const suggestionIdParam = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  suggestionId: uuidId(),
});

/**
 * Owner approves: the days (and summary) the suggestion changed are applied
 * onto the itinerary as stored now, not the member's whole snapshot, so edits
 * that landed after the suggestion was filed survive (SHAN-563).
 */
tripGroupsRoutes.post(
  "/:slug/itinerary/suggestions/:suggestionId/approve",
  photoSearchLimit,
  zValidator("param", suggestionIdParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug, suggestionId } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (group.ownerId !== userId) {
      return c.json({ error: "Only the group owner can approve suggestions" }, 403);
    }
    const suggestion = await getSuggestionById(suggestionId);
    if (!suggestion || suggestion.groupId !== group.id) {
      return c.json({ error: "Not found" }, 404);
    }
    const proposed = itinerarySchema.safeParse(suggestion.itinerary);
    if (!proposed.success) {
      return c.json({ error: "Stored suggestion no longer matches the itinerary schema" }, 422);
    }
    // The status-guarded claim inside the transaction keeps concurrent
    // approve/reject race-safe (the loser gets "resolved" → 409).
    const result = await approveSuggestion(group.id, suggestionId, userId, (stored) => {
      const current = itinerarySchema.safeParse(stored);
      return mergeSuggestedItinerary(
        current.success ? current.data : null,
        proposed.data,
        suggestion.changedDays,
        suggestion.summaryChanged,
      );
    });
    if (result === "resolved") return c.json({ error: "Suggestion already resolved" }, 409);
    if (result === "invalid") {
      return c.json(
        { error: "Applying this suggestion to the current itinerary would leave it invalid" },
        409,
      );
    }
    await autoFillLocationPhotos(group.id, result.itinerary).catch(() => {});
    return c.json({
      suggestion: { id: suggestionId, status: "approved" },
      itinerary: result.itinerary,
      itineraryGeneratedAt: result.itineraryGeneratedAt.toISOString(),
    });
  },
);

/** Owner rejects: suggestion is resolved without touching the itinerary. */
tripGroupsRoutes.post(
  "/:slug/itinerary/suggestions/:suggestionId/reject",
  zValidator("param", suggestionIdParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug, suggestionId } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (group.ownerId !== userId) {
      return c.json({ error: "Only the group owner can reject suggestions" }, 403);
    }
    const suggestion = await getSuggestionById(suggestionId);
    if (!suggestion || suggestion.groupId !== group.id) {
      return c.json({ error: "Not found" }, 404);
    }
    const resolved = await resolveSuggestion(suggestionId, "rejected", userId);
    if (!resolved) return c.json({ error: "Suggestion already resolved" }, 409);
    return c.json({ suggestion: { id: suggestionId, status: "rejected" } });
  },
);

tripGroupsRoutes.delete(
  "/:slug/ideas/:ideaId",
  zValidator("param", ideaIdParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug, ideaId } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    const idea = await getIdeaById(ideaId);
    if (!idea || idea.groupId !== group.id) return c.json({ error: "Not found" }, 404);
    if (idea.authorId !== userId) return c.json({ error: "Only the author can delete" }, 403);
    const ok = await deleteIdeaById(ideaId, userId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  },
);

// ---------------------------------------------------------------------------
// Itinerary photos (SHAN-275, Phase 5)
// ---------------------------------------------------------------------------

const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

function photoJson(p: TripGroupPhotoMeta, slug: string) {
  return {
    id: p.id,
    day: p.day,
    source: p.source,
    uploaderId: p.uploaderId,
    // user rows serve from our raw route; unsplash rows hotlink.
    url:
      p.source === "user"
        ? `/api/trip-groups/${slug}/itinerary/photos/${p.id}/raw`
        : p.externalUrl,
    attribution: p.attribution,
    createdAt: p.createdAt.toISOString(),
  };
}

/** List photo metadata for the group (member-gated). */
tripGroupsRoutes.get(
  "/:slug/itinerary/photos",
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (!(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    const photos = await listPhotos(group.id);
    return c.json({ photos: photos.map((p) => photoJson(p, slug)) });
  },
);

/** Upload a photo for a day (member-gated, multipart, magic-byte sniffed). */
tripGroupsRoutes.post(
  "/:slug/itinerary/photos",
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (!(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    const contentType = c.req.header("Content-Type") ?? "";
    if (!contentType.includes("multipart/form-data")) {
      return c.json({ error: "Expected multipart/form-data with 'file' and 'day' fields" }, 400);
    }
    const form = await readForm(c);
    if (!form) return c.json(UNREADABLE_FORM, 400);
    const file = form.get("file");
    const dayRaw = form.get("day");
    const day = Number(typeof dayRaw === "string" ? dayRaw : NaN);
    if (!(file instanceof File)) {
      return c.json({ error: "Missing 'file' in multipart upload" }, 400);
    }
    if (!Number.isInteger(day) || day < 1 || day > 365) {
      return c.json({ error: "'day' must be an integer between 1 and 365" }, 400);
    }
    if (file.size === 0) return c.json({ error: "Empty file" }, 400);
    if (file.size > PHOTO_MAX_BYTES) {
      return c.json({ error: "Image too large (max 5MB)" }, 413);
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const sniffedMime = sniffImageMime(buffer);
    if (!sniffedMime) {
      return c.json({ error: "Unsupported image type — png/jpeg/gif/webp only" }, 415);
    }
    const photo = await uploadWithinCap(userId, () =>
      insertUserPhoto({
        groupId: group.id,
        day,
        uploaderId: userId,
        mimeType: sniffedMime,
        data: buffer,
      }),
    );
    return c.json({ photo: photoJson(photo, slug) }, 201);
  },
);

/** Delete a photo: its uploader or the group owner. Unsplash rows count
 * as owner-managed (uploaderId is null). */
tripGroupsRoutes.delete(
  "/:slug/itinerary/photos/:photoId",
  zValidator("param", photoIdOnlyParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug, photoId } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    const meta = await getPhotoMeta(photoId);
    if (!meta || meta.groupId !== group.id) return c.json({ error: "Not found" }, 404);
    const allowed = meta.uploaderId === userId || group.ownerId === userId;
    if (!allowed) {
      return c.json({ error: "Only the uploader or group owner can delete a photo" }, 403);
    }
    const ok = await deletePhotoById(photoId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  },
);

/**
 * Owner-triggered Unsplash fallback: every itinerary day that has a
 * location and zero photos gets one hotlinked Unsplash hit. Partial
 * success is fine — days whose search fails are reported, not fatal.
 */
tripGroupsRoutes.post(
  "/:slug/itinerary/photos/unsplash-fill",
  photoSearchLimit,
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (group.ownerId !== userId) {
      return c.json({ error: "Only the group owner can fill photos from Unsplash" }, 403);
    }
    const itin = itinerarySchema.safeParse(group.itinerary);
    if (!itin.success) {
      return c.json({ error: "No itinerary yet — consolidate first" }, 400);
    }
    // Delegates to the shared one-photo-per-location fill (SHAN-280).
    const { created, skipped } = await autoFillLocationPhotos(group.id, itin.data);
    if (created.length === 0 && skipped.length === 0) {
      return c.json({ photos: [], skipped: [], message: "Every location already has a photo" });
    }
    // All-fail with a key problem reads as upstream trouble → 502.
    if (created.length === 0 && skipped.length > 0) {
      return c.json({ error: `Unsplash fill failed: ${skipped[0].reason}`, skipped }, 502);
    }
    return c.json({ photos: created.map((p) => photoJson(p, slug)), skipped });
  },
);

// ---------------------------------------------------------------------------
// Margin notes + sections (SHAN-283)
// ---------------------------------------------------------------------------

const noteBody = z.object({
  anchorType: z.enum(["group", "day", "activity"]),
  // SHAN-696: anchor_day is int4, so an unbounded day reached Postgres and
  // came back as a 500 "out of range for type integer" instead of a 400.
  anchorDay: int4Positive.nullable().optional().default(null),
  // Trim before validating so a whitespace-only anchorActivity collapses to ""
  // and trips the "required for activity notes" guard below instead of being
  // stored as a blank anchor. Order matters in zod: .trim() must precede any
  // length check (SHAN-427).
  anchorActivity: z.string().trim().max(300).nullable().optional().default(null),
  // .trim().min(1) rejects a whitespace-only body up front. Previously
  // z.string().min(1) passed "   ", which the handler then trimmed to "" and
  // persisted as an empty margin note (SHAN-427).
  body: z.string().trim().min(1).max(1000),
});

function noteJson(n: TripGroupNote) {
  return {
    id: n.id,
    authorId: n.authorId,
    authorName: n.authorName,
    anchorType: n.anchorType,
    anchorDay: n.anchorDay,
    anchorActivity: n.anchorActivity,
    body: n.body,
    createdAt: n.createdAt.toISOString(),
  };
}

tripGroupsRoutes.get("/:slug/notes", zValidator("param", slugParam), async (c) => {
  const userId = c.get("userId");
  const { slug } = c.req.valid("param");
  const group = await getGroupBySlug(slug);
  if (!group) return c.json({ error: "Not found" }, 404);
  if (!(await isMember(group.id, userId))) {
    return c.json({ error: "Not a member of this group" }, 403);
  }
  const notes = await listNotes(group.id);
  return c.json({ notes: notes.map(noteJson) });
});

tripGroupsRoutes.post(
  "/:slug/notes",
  zValidator("param", slugParam),
  zValidator("json", noteBody),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const input = c.req.valid("json");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (!(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    if (input.anchorType !== "group" && input.anchorDay === null) {
      return c.json({ error: "anchorDay is required for day/activity notes" }, 400);
    }
    if (input.anchorType === "activity" && !input.anchorActivity) {
      return c.json({ error: "anchorActivity is required for activity notes" }, 400);
    }
    const note = await createNote({
      groupId: group.id,
      authorId: userId,
      anchorType: input.anchorType,
      anchorDay: input.anchorType === "group" ? null : input.anchorDay,
      anchorActivity: input.anchorType === "activity" ? input.anchorActivity : null,
      body: input.body,
    });
    return c.json({ note: noteJson(note) }, 201);
  },
);

const noteIdParam = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  noteId: uuidId(),
});

tripGroupsRoutes.delete(
  "/:slug/notes/:noteId",
  zValidator("param", noteIdParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug, noteId } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    const note = await getNoteById(noteId);
    if (!note || note.groupId !== group.id) return c.json({ error: "Not found" }, 404);
    if (note.authorId !== userId && group.ownerId !== userId) {
      return c.json({ error: "Only the note author or group owner can delete a note" }, 403);
    }
    const ok = await deleteNoteById(noteId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  },
);

const sectionItemSchema = z.object({
  id: z.string().min(1).max(64),
  // .trim().min(1) rejects whitespace-only to-do text. The PUT /sections
  // handler passes the parsed patch straight to updateSection without trimming,
  // so before SHAN-427 a "   " item text persisted verbatim and rendered as a
  // blank checkbox row shared across the group.
  text: z.string().trim().min(1).max(500),
  done: z.boolean(),
  // Trim attribution; collapse a blank/whitespace name to null rather than
  // storing padded or empty text (SHAN-427).
  addedBy: z
    .string()
    .max(120)
    .nullable()
    .optional()
    .default(null)
    .transform((v) => {
      const t = v?.trim() ?? "";
      return t.length ? t : null;
    }),
});

const createSectionBody = z.object({
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["todo"]).optional().default("todo"),
});

const itemIdSchema = z.string().min(1).max(64);

const updateSectionBody = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    items: z.array(sectionItemSchema).max(MAX_SECTION_ITEMS).optional(),
    // SHAN-557: deltas applied to the section as it stands, under a row lock.
    // `items` is built from the copy the caller's tab loaded, so sending it
    // undid any check, add or removal another member made in the meantime.
    addItems: z.array(sectionItemSchema).max(MAX_SECTION_ITEMS).optional(),
    removeItemIds: z.array(itemIdSchema).max(MAX_SECTION_ITEMS).optional(),
    setItemsDone: z
      .array(z.object({ id: itemIdSchema, done: z.boolean() }))
      .max(MAX_SECTION_ITEMS)
      .optional(),
  })
  .refine((b) => b.items === undefined || !isItemDelta(b), {
    message: "Send items or the addItems/removeItemIds/setItemsDone deltas, not both",
  });

function sectionJson(s: TripGroupSection) {
  return {
    id: s.id,
    createdBy: s.createdBy,
    title: s.title,
    kind: s.kind,
    items: s.items,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

tripGroupsRoutes.get("/:slug/sections", zValidator("param", slugParam), async (c) => {
  const userId = c.get("userId");
  const { slug } = c.req.valid("param");
  const group = await getGroupBySlug(slug);
  if (!group) return c.json({ error: "Not found" }, 404);
  if (!(await isMember(group.id, userId))) {
    return c.json({ error: "Not a member of this group" }, 403);
  }
  const sections = await listSections(group.id);
  return c.json({ sections: sections.map(sectionJson) });
});

tripGroupsRoutes.post(
  "/:slug/sections",
  zValidator("param", slugParam),
  zValidator("json", createSectionBody),
  async (c) => {
    const userId = c.get("userId");
    const { slug } = c.req.valid("param");
    const { title, kind } = c.req.valid("json");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (!(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    const section = await createSection({
      groupId: group.id,
      createdBy: userId,
      title,
      kind,
    });
    return c.json({ section: sectionJson(section) }, 201);
  },
);

const sectionIdParam = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  sectionId: uuidId(),
});

/** Everyone in the group can contribute — any member may update items. */
tripGroupsRoutes.put(
  "/:slug/sections/:sectionId",
  zValidator("param", sectionIdParam),
  zValidator("json", updateSectionBody),
  async (c) => {
    const userId = c.get("userId");
    const { slug, sectionId } = c.req.valid("param");
    const patch = c.req.valid("json");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    if (!(await isMember(group.id, userId))) {
      return c.json({ error: "Not a member of this group" }, 403);
    }
    const existing = await getSectionById(sectionId);
    if (!existing || existing.groupId !== group.id) return c.json({ error: "Not found" }, 404);
    let { title, items, ...delta } = patch;
    // SHAN-743: sign added items with the caller's name, never the body's.
    // Checked against the copy read above; an id added since then is one the
    // delta merge skips anyway, so the locked re-read cannot disagree.
    if (items !== undefined || delta.addItems !== undefined) {
      const callerName = await getUserName(userId);
      if (items) items = attributeItems(items, existing.items, callerName);
      if (delta.addItems) {
        delta = { ...delta, addItems: attributeItems(delta.addItems, existing.items, callerName) };
      }
    }
    const section = isItemDelta(delta)
      ? await applySectionItemDelta(sectionId, delta, title)
      : await updateSection(sectionId, { title, items });
    if (section === "too_many") {
      return c.json({ error: `A section holds at most ${MAX_SECTION_ITEMS} items` }, 400);
    }
    return section
      ? c.json({ section: sectionJson(section) })
      : c.json({ error: "Not found" }, 404);
  },
);

tripGroupsRoutes.delete(
  "/:slug/sections/:sectionId",
  zValidator("param", sectionIdParam),
  async (c) => {
    const userId = c.get("userId");
    const { slug, sectionId } = c.req.valid("param");
    const group = await getGroupBySlug(slug);
    if (!group) return c.json({ error: "Not found" }, 404);
    const section = await getSectionById(sectionId);
    if (!section || section.groupId !== group.id) return c.json({ error: "Not found" }, 404);
    if (section.createdBy !== userId && group.ownerId !== userId) {
      return c.json({ error: "Only the section creator or group owner can delete a section" }, 403);
    }
    const ok = await deleteSectionById(sectionId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  },
);
