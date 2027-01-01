import { Hono } from "hono";
import { z } from "zod";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { vocabWords } from "@/db/schema";
import { requireAuth, requireScope } from "@/modules/auth/middleware";
import { requireSiteOwner } from "@/modules/auth/site-owner";
import { createPATRateLimit, createPaidRateLimit } from "@/modules/shared/rate-limit";
import { trimmedOptional, trimmedRequired, uuidId } from "@/modules/shared/validators";
import { zValidator } from "@/modules/shared/zod-validator";
import { upsertLocation } from "@/modules/practice/locations-repo";
import { vocabEditStamp } from "@/modules/vocabulary/edit-stamp";
import { categoryKey, normalizeCategory } from "./category";
import { isDanceCategory, isDanceSql } from "./dance";
import { inCategories, matchesSearch, memorizedAt, notMemorizedAt } from "./entry-filters";
import { applyLocationDelta, computeLongTermMemorized, normalizeLocations } from "./memorization";
import { buildHints, judgeRecital } from "./recite";

/**
 * SHAN-575: recite. Mounted at the root of knowledgeRoutes, so the paths below
 * are /api/knowledge/recite/deck, /api/knowledge/entries/:id/recite and
 * /api/knowledge/entries/:id/dance.
 *
 * Recite works on the caller's own cards: the ones they created plus the
 * ownerless legacy rows, which is exactly the set PUT /entries/:id lets them
 * write to. A pass writes to the card, so a deck that offered anything else
 * would hand out cards whose pass could only 403.
 *
 * Only the site's owner recites: a pass shows on a public card, and a card with
 * no creator counts as the owner's.
 */
export const reciteRoutes = new Hono();

/** A deck is one sitting. Prod holds 62 cards; this only bounds the response. */
const MAX_DECK = 500;

const deckRateLimit = createPATRateLimit({ bucket: "knowledge-recite-deck", limitPerMinute: 30 });
// Every attempt can be a model call, so the account gets a budget, browser
// sessions included; a person typing answers will not come near it. A dance
// mark is recite's analogue of a typed pass, so it spends from the same budget.
const attemptRateLimit = createPaidRateLimit({
  bucket: "knowledge-recite-attempts",
  limitPerMinute: 60,
  limitPerDay: 1000,
});

const deckSchema = z
  .object({
    location: trimmedRequired(120),
    categories: z.array(trimmedRequired(100)).max(50).optional(),
    // Owner request: the deck narrows the way /knowledge's filters narrow the
    // list, so "Recite these" deals exactly the cards on screen. The bounds are
    // GET /entries' own (search 255, location 120).
    search: trimmedOptional(255),
    memorizedAt: trimmedRequired(120).optional(),
    // A random pick may land on a card already memorized here (it falls back
    // to those once the rest are done), so it asks for them too.
    includeMemorized: z.boolean().optional(),
  })
  .strict();

const attemptSchema = z
  .object({
    location: trimmedRequired(120),
    answer: trimmedRequired(5000),
    /** 1-based attempt number for this card in this sitting; picks the hint a miss reveals. */
    attempt: z.number().int().min(1).max(50).default(1),
  })
  .strict();

const danceSchema = z.object({ location: trimmedRequired(120) }).strict();

const idParam = z.object({ id: uuidId("Invalid UUID") });

/** Built per request, never at module scope: the route tests mock @/db/schema partially. */
function ownedBy(userId: string) {
  return or(isNull(vocabWords.createdBy), eq(vocabWords.createdBy, userId));
}

function hasDefinition() {
  return sql`coalesce(trim(${vocabWords.definition}), '') <> ''`;
}

function recitable() {
  // A typed card with nothing to recite cannot be passed, so it never enters a
  // deck. A dance card is danced, not typed, so it comes up with only a video
  // link, or with nothing at all (owner request).
  return or(hasDefinition(), isDanceSql());
}

/** ownedBy() for a row already read: the creator, or a legacy row with none. */
function isOwnedBy(card: { createdBy: string | null }, userId: string) {
  return card.createdBy === null || card.createdBy === userId;
}

/**
 * Records a place on a card. A typed pass and a dance mark both land here, so
 * the two can never record a place differently. `name` is the saved place's
 * canonical name. `added` is false when the card already held the place, in
 * any casing. Null when the card is gone.
 */
async function recordPlace(id: string, name: string) {
  return db.transaction(async (tx) => {
    // FOR UPDATE, as in PUT /entries/:id: practice's vocab SRS appends to the
    // same array under the same lock, so neither write can drop the other's.
    const [row] = await tx
      .select({ locations: vocabWords.memorizationLocations })
      .from(vocabWords)
      .where(eq(vocabWords.id, id))
      .for("update");
    if (!row) return null;
    // Decided under the lock, so a dance mark offers Undo only when this very
    // write put the place on the card, never for one another tab recorded.
    const key = name.toLowerCase();
    const added = !normalizeLocations(row.locations).some((l) => l.toLowerCase() === key);
    const locations = applyLocationDelta(row.locations, [name]);
    // SHAN-773: recording a place the card already holds (practice memorized
    // it there mid-sitting, a second tab, a retried pass) changes nothing.
    const set = { memorizationLocations: locations, longTermMemorized: computeLongTermMemorized(locations) };
    const [entry] = await tx
      .update(vocabWords)
      .set({ ...set, updatedAt: vocabEditStamp(set) })
      .where(eq(vocabWords.id, id))
      .returning();
    return entry ? { entry, added } : null;
  });
}

// The deck for one place. Saving the place is part of asking for its deck: the
// recite page offers your saved locations, and a name you type that is not one
// of them becomes one here (practice_locations, the same list practice mode
// uses). Answering "where are you" is the whole act of creating it.
reciteRoutes.post(
  "/recite/deck",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  deckRateLimit,
  zValidator("json", deckSchema),
  async (c) => {
    const userId = c.get("userId") as string;
    const { location, categories, search, memorizedAt: heldAt, includeMemorized } = c.req.valid("json");

    const saved = await upsertLocation(userId, location);
    if (!saved) return c.json({ error: "Location is blank after normalization" }, 400);

    // Your recitable cards that match the filters, wherever they are memorized.
    // The category, search and place tests are GET /entries' own
    // (entry-filters.ts), so "Dance" deals the cards the Dance filter lists.
    const view = and(
      ownedBy(userId),
      recitable(),
      categories?.length ? inCategories(categories) : undefined,
      search ? matchesSearch(search) : undefined,
      heldAt ? memorizedAt(heldAt) : undefined
    );
    const deal = includeMemorized ? view : and(view, notMemorizedAt(saved.name));

    const [cards, byCategory, [counted]] = await Promise.all([
      // random() is fine at this size; the deck is shuffled once per sitting,
      // and the client walks it in the order it arrives.
      db.select().from(vocabWords).where(deal).orderBy(sql`random()`).limit(MAX_DECK),
      // One count per category however a row stored its casing, the way
      // GET /categories lists them.
      db
        .select({
          category: categoryKey(),
          total: sql<number>`count(*)::int`,
          remaining: sql<number>`(count(*) filter (where ${notMemorizedAt(saved.name)}))::int`,
        })
        .from(vocabWords)
        .where(and(ownedBy(userId), recitable()))
        .groupBy(categoryKey())
        .orderBy(categoryKey()),
      // How many cards the filters match at any place, so an empty deal can
      // tell "nothing here" from "all of it is memorized here already".
      db.select({ matched: sql<number>`count(*)::int` }).from(vocabWords).where(view),
    ]);

    return c.json({
      location: { id: saved.id, name: saved.name },
      // In the form `categories` names them, so the recite page's category
      // chips also take in a card stored before the lowercase rule.
      cards: cards.map((card) => ({ ...card, category: normalizeCategory(card.category) })),
      total: cards.length,
      matched: counted?.matched ?? 0,
      categories: byCategory,
    });
  }
);

// Grade one recital. A pass records the place on the card; a miss returns the
// next hint. Nothing is written on a miss.
reciteRoutes.post(
  "/entries/:id/recite",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  attemptRateLimit,
  zValidator("param", idParam),
  zValidator("json", attemptSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId") as string;
    const { location, answer, attempt } = c.req.valid("json");

    const [card] = await db.select().from(vocabWords).where(eq(vocabWords.id, id));
    if (!card) return c.json({ error: "Entry not found" }, 404);
    if (!isOwnedBy(card, userId)) {
      return c.json({ error: "You can only recite entries you created" }, 403);
    }
    // A dance card is recorded through /dance, never graded (owner request): its
    // definition is a video link, so no typed answer could match it.
    if (isDanceCategory(card.category)) {
      return c.json({ error: "Dance cards are danced, not typed" }, 422);
    }
    const reference = card.definition?.trim();
    if (!reference) return c.json({ error: "This entry has no definition to recite" }, 422);

    let verdict;
    try {
      verdict = await judgeRecital({ prompt: card.word, reference, recital: answer });
    } catch (err) {
      console.error("[recite] grading failed with no fallback left:", (err as Error).message);
      return c.json({ error: "Grading is unavailable right now. Try again in a moment." }, 503);
    }

    if (!verdict.correct) {
      const hints = buildHints(card);
      const hintNumber = Math.min(attempt, hints.length);
      return c.json({
        ...verdict,
        hint: hints[hintNumber - 1] ?? null,
        hintNumber,
        hintsTotal: hints.length,
      });
    }

    // Canonical casing: typing "MIRRA" at a saved "Mirra" records "Mirra".
    const saved = await upsertLocation(userId, location);
    if (!saved) return c.json({ error: "Location is blank after normalization" }, 400);

    const recorded = await recordPlace(id, saved.name);
    if (!recorded) return c.json({ error: "Entry not found" }, 404);

    return c.json({ ...verdict, memorizedAt: saved.name, entry: recorded.entry });
  }
);

// "Nailed it" on a dance card (owner request): the dancer says they danced the
// move from memory, and the place is recorded the way a typed pass records it.
// Nothing is graded, so a card with no definition can be danced too. `added`
// tells the client whether this mark put the place on the card, so Undo only
// takes back a place this mark added.
reciteRoutes.post(
  "/entries/:id/dance",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  attemptRateLimit,
  zValidator("param", idParam),
  zValidator("json", danceSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId") as string;
    const { location } = c.req.valid("json");

    const [card] = await db
      .select({ createdBy: vocabWords.createdBy, category: vocabWords.category })
      .from(vocabWords)
      .where(eq(vocabWords.id, id));
    if (!card) return c.json({ error: "Entry not found" }, 404);
    if (!isOwnedBy(card, userId)) {
      return c.json({ error: "You can only recite entries you created" }, 403);
    }
    if (!isDanceCategory(card.category)) {
      return c.json({ error: "This entry is not a dance card" }, 422);
    }

    // Canonical casing, as in a typed pass: "concord home" records "Concord Home".
    const saved = await upsertLocation(userId, location);
    if (!saved) return c.json({ error: "Location is blank after normalization" }, 400);

    const recorded = await recordPlace(id, saved.name);
    if (!recorded) return c.json({ error: "Entry not found" }, 404);

    return c.json({ memorizedAt: saved.name, added: recorded.added, entry: recorded.entry });
  }
);
