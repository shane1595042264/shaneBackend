import { Hono } from "hono";
import { zValidator } from "@/modules/shared/zod-validator";
import { z } from "zod";
import { db } from "@/db/client";
import { vocabWords, vocabConnections } from "@/db/schema";
import { desc, eq, ne, and, or, ilike, sql, inArray } from "drizzle-orm";
import { enrichWord } from "@/modules/vocabulary/ai-enricher";
import { enrichPatch } from "@/modules/vocabulary/enrich-patch";
import { withVocabKeyLock, type Tx } from "@/modules/vocabulary/key-lock";
import { vocabEditStamp } from "@/modules/vocabulary/edit-stamp";
import { classifyNote } from "./classifier";
import { postToBilibili } from "./bilibili";
import { ingestSingle, mergeSource, type CallerSource } from "./ingest";
import { applyLocationDelta, normalizeLocations, computeLongTermMemorized } from "./memorization";
import { reciteRoutes } from "./recite-routes";
import { buildTermIndex, MAX_TERMS } from "./terms";
import { optionalAuth, requireAuth, requireScope } from "@/modules/auth/middleware";
import { createPATRateLimit } from "@/modules/shared/rate-limit";
import { likeContains } from "@/modules/shared/like";
import {
  trimmedRequired,
  trimmedOptional,
  trimmedClearable,
  trimmedNullish,
  trimmedLabels,
  pageOffset,
  uuidId,
} from "@/modules/shared/validators";
import {
  createComment as createKnowledgeComment,
  getComment as getKnowledgeComment,
  listForEntry as listKnowledgeComments,
  updateComment as updateKnowledgeComment,
  deleteComment as deleteKnowledgeComment,
} from "./comments-repo";

export const knowledgeRoutes = new Hono();

const uuidParamSchema = z.object({
  id: uuidId("Invalid UUID"),
});

// SHAN-415: filter params are bounded (read-side counterpart to SHAN-396's
// write-payload bounds). `search` fans out into ~7 ILIKE %pattern% scans and
// `label` into a jsonb containment check, so an unbounded multi-MB value on
// these public GETs is an economic-DoS surface. Bounds are additive — no .min()
// so empty/ignored params keep current behavior; every realistic filter is far
// under the cap. Oversized values now 400 at zod before hitting Postgres.
export const wordsQuerySchema = z.object({
  language: z.string().max(100).optional(),
  label: z.string().max(100).optional(),
  search: z.string().max(255).optional(),
  category: z.string().max(100).optional(),
  // Filter by source.app — case-insensitive match against the jsonb source column.
  // Lets clients browse "all entries from <app>" (e.g. ?app=nibbler).
  app: z.string().min(1).max(100).optional(),
  // SHAN-485: filter by a memorization location (SHAN-339's location-memorization
  // technique) — case-insensitive membership test against the jsonb array. Cap is
  // 120 to match the per-location bound on PUT /entries.
  location: z.string().min(1).max(120).optional(),
  // SHAN-555: the inverse — cards NOT yet memorized at this location, so the
  // reader can pull up what still needs practice wherever they are standing.
  // A place no card has been memorized at matches every card.
  excludeLocation: z.string().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  // SHAN-529: bounded — an unbounded offset let 1e30 through to the OFFSET
  // parameter and Postgres threw, turning a bad request into a 500.
  offset: pageOffset,
});

const wordIdQuerySchema = z.object({
  wordId: uuidId("Invalid UUID"),
});

// ---------------------------------------------------------------------------
// Smart Note Input — AI classifies and creates entry.
// Accepts JWT (browser) or PAT with knowledge:write scope.
// Three request shapes: { text } (legacy), { text, source }, { notes: [...] }.
// ---------------------------------------------------------------------------

const sourceObjectSchema = z
  .object({
    app: trimmedNullish(100),
    book: trimmedNullish(255),
    author: trimmedNullish(255),
    location: trimmedNullish(255),
    rawContext: trimmedNullish(5000),
  })
  .strict();

export const sourceInputSchema = z.union([trimmedRequired(100), sourceObjectSchema]);

const singleNoteSchema = z
  .object({
    text: trimmedRequired(5000),
    source: sourceInputSchema.optional(),
  })
  .strict();

const batchNotesSchema = z
  .object({
    notes: z.array(singleNoteSchema).min(1).max(50),
  })
  .strict();

const noteSchema = z.union([singleNoteSchema, batchNotesSchema]);

type SingleNoteInput = z.infer<typeof singleNoteSchema>;
function normalizeSourceInput(input: SingleNoteInput["source"]): CallerSource | null {
  if (input === undefined) return null;
  if (typeof input === "string") {
    return { app: input, book: null, author: null, location: null, rawContext: null };
  }
  return {
    app: input.app ?? null,
    book: input.book ?? null,
    author: input.author ?? null,
    location: input.location ?? null,
    rawContext: input.rawContext ?? null,
  };
}

const singleRateLimit = createPATRateLimit({
  bucket: "knowledge-notes-single",
  limitPerMinute: 30,
});
const batchRateLimit = createPATRateLimit({
  bucket: "knowledge-notes-batch",
  limitPerMinute: 5,
});
// POST /entries shares the same vocabWords table as /notes but is a manual
// single-row create (no LLM classification — optional enrichment is the same
// Claude call as the vocabulary path). 30/min mirrors the /notes single bucket
// and SHAN-310's "vocabulary-writes". Separate bucket so a hammered manual
// loop can't lock out the batch /notes path or vice versa.
const entriesWriteRateLimit = createPATRateLimit({
  bucket: "knowledge-entries-write",
  limitPerMinute: 30,
});
// SHAN-604: the rest of the knowledge writes were unthrottled. Edits, deletes
// and connections share the card bucket above. Enrich sends an LLM request on
// every call, so it gets the tight bucket the vocabulary copy has had since
// SHAN-310; comments get their own, like journal and blog, so a chatty
// commenter cannot lock out card edits.
const enrichRateLimit = createPATRateLimit({
  bucket: "knowledge-enrich",
  limitPerMinute: 10,
});
const commentsWriteRateLimit = createPATRateLimit({
  bucket: "knowledge-comments-write",
  limitPerMinute: 30,
});

knowledgeRoutes.post(
  "/notes",
  requireAuth,
  requireScope("knowledge:write"),
  zValidator("json", noteSchema),
  async (c, next) => {
    const body = c.req.valid("json");
    const limiter = "notes" in body ? batchRateLimit : singleRateLimit;
    return limiter(c, next);
  },
  async (c) => {
    const body = c.req.valid("json");
    const tokenId = c.get("tokenId") as string | null;
    const userId = (c.get("userId") as string | null) ?? null;
    const start = Date.now();

    try {
      if ("text" in body) {
        const callerSource = normalizeSourceInput(body.source);
        const entry = await ingestSingle(body.text, callerSource, userId);
        const sourceApp = (entry as any)?.source?.app ?? "manual";
        console.log(
          `[ingest] token=${tokenId ?? "jwt"} source=${sourceApp} entries=1 ms=${Date.now() - start}`
        );
        return c.json({ entries: [entry] }, 201);
      }

      // Batch path.
      const entries: unknown[] = [];
      const failures: { index: number; text: string; error: string }[] = [];
      const seen = new Set<string>();

      const classifiedResults = await Promise.allSettled(
        body.notes.map((n) => classifyNote(n.text))
      );

      for (let i = 0; i < body.notes.length; i++) {
        const note = body.notes[i];
        const result = classifiedResults[i];
        if (result.status === "rejected") {
          const err = result.reason instanceof Error ? result.reason.message : String(result.reason);
          failures.push({ index: i, text: note.text, error: err });
          continue;
        }
        const classified = result.value;
        const dedupeKey = `${classified.word}|${classified.language}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const callerSource = normalizeSourceInput(note.source);
        const source = mergeSource(callerSource, classified.source, note.text);
        try {
          const [entry] = await db
            .insert(vocabWords)
            .values({
              word: classified.word,
              language: classified.language,
              category: classified.category,
              definition: classified.definition || null,
              pronunciation: classified.pronunciation || null,
              partOfSpeech: classified.partOfSpeech || null,
              exampleSentence: classified.exampleSentence || null,
              labels: classified.labels,
              aiMetadata: {
                enrichedAt: new Date().toISOString(),
                originalNote: note.text,
                classifiedCategory: classified.category,
              },
              source,
              createdBy: userId,
            })
            .returning();
          entries.push(entry);
          postToBilibili(entry).catch(() => {});
        } catch (insertErr) {
          const err = insertErr instanceof Error ? insertErr.message : String(insertErr);
          failures.push({ index: i, text: note.text, error: err });
        }
      }

      console.log(
        `[ingest] token=${tokenId ?? "jwt"} batch=${body.notes.length} ok=${entries.length} failed=${failures.length} ms=${Date.now() - start}`
      );

      if (entries.length === 0 && failures.length > 0) {
        return c.json({ entries: [], failures }, 502);
      }
      if (failures.length > 0) {
        return c.json({ entries, failures }, 207);
      }
      return c.json({ entries, failures: [] }, 201);
    } catch (err: any) {
      console.error("[knowledge] POST /notes error:", err.message, err.stack);
      // Distinguish LLM-chain exhaustion from generic backend errors so callers can
      // retry intelligently. The shared llm module throws this exact message string
      // when Anthropic, Gemini, and Groq have all failed (see shared/llm.ts:223).
      // Return safe, caller-actionable messages — never the raw err.message, which
      // can carry Postgres/driver internals.
      if (err?.message?.includes("All LLM providers failed")) {
        return c.json(
          { error: "Language model providers are temporarily unavailable. Please retry." },
          502
        );
      }
      return c.json({ error: "Internal Server Error" }, 500);
    }
  }
);

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

knowledgeRoutes.get("/categories", async (c) => {
  const result = await db
    .selectDistinct({ category: vocabWords.category })
    .from(vocabWords)
    .orderBy(vocabWords.category);
  return c.json({ categories: result.map((r) => r.category) });
});

// ---------------------------------------------------------------------------
// Terms (SHAN-712): the glossary the reading surfaces underline from
// ---------------------------------------------------------------------------

// Public like every knowledge read, one small row per card, and ETag'd by
// conditionalGet, so a page that already has it gets a 304.
knowledgeRoutes.get("/terms", async (c) => {
  const rows = await db
    .select({
      id: vocabWords.id,
      word: vocabWords.word,
      definition: vocabWords.definition,
      category: vocabWords.category,
      language: vocabWords.language,
      partOfSpeech: vocabWords.partOfSpeech,
      pronunciation: vocabWords.pronunciation,
    })
    .from(vocabWords)
    .where(sql`length(trim(coalesce(${vocabWords.definition}, ''))) > 0`)
    .orderBy(desc(vocabWords.updatedAt), desc(vocabWords.id))
    .limit(MAX_TERMS);
  return c.json({ terms: buildTermIndex(rows) });
});

// ---------------------------------------------------------------------------
// Entries CRUD (renamed from "words" but same structure)
// ---------------------------------------------------------------------------

// Length bounds mirror the vocabWords column types so an oversized value fails
// validation with a clean 400 instead of slipping past zod and tripping a
// Postgres "value too long for type character varying(N)" 500. The text/jsonb
// columns have no DB limit, so we cap them here to keep a single request from
// storing a multi-megabyte blob (same posture as POST /notes: text 5000, array 50).
const createWordSchema = z.object({
  word: trimmedRequired(255),
  language: trimmedRequired(50),
  category: trimmedRequired(100).optional().default("vocabulary"),
  definition: trimmedOptional(20000),
  pronunciation: trimmedOptional(255),
  partOfSpeech: trimmedOptional(50),
  exampleSentence: trimmedOptional(2000),
  labels: trimmedLabels(100, 50),
  autoEnrich: z.boolean().optional(),
});

// List entries with optional filters
knowledgeRoutes.get("/entries", zValidator("query", wordsQuerySchema), async (c) => {
  try {
    const { language, label, search, category, app, location, excludeLocation, limit, offset } =
      c.req.valid("query");

    const conditions = [];
    if (language) conditions.push(eq(vocabWords.language, language));
    if (category) conditions.push(eq(vocabWords.category, category));
    if (app) {
      // ->> extracts source.app as text; lower() on both sides keeps the match
      // case-insensitive without forcing callers to canonicalise (e.g. nibbler
      // vs Nibbler vs NIBBLER all hit the same set of rows).
      conditions.push(sql`lower(${vocabWords.source}->>'app') = lower(${app})`);
    }
    if (location) {
      // Membership test over the jsonb array rather than containment (@>) so the
      // match can be case-insensitive — locations are free text and the same place
      // gets typed "Cafe" and "cafe" across sessions.
      conditions.push(
        sql`EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(coalesce(${vocabWords.memorizationLocations}, '[]'::jsonb)) AS loc
          WHERE lower(loc) = lower(${location})
        )`
      );
    }
    if (excludeLocation) {
      // Same case-insensitive membership test, negated. coalesce() keeps cards
      // with a NULL array in the result: never memorized anywhere means not
      // memorized here either.
      conditions.push(
        sql`NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(coalesce(${vocabWords.memorizationLocations}, '[]'::jsonb)) AS loc
          WHERE lower(loc) = lower(${excludeLocation})
        )`
      );
    }
    if (search) {
      // SHAN-545: escaped, not interpolated. Wrapping the raw term in percent
      // signs made a search for "_" or "%" match every row in the table.
      const pattern = likeContains(search);
      conditions.push(
        or(
          ilike(vocabWords.word, pattern),
          ilike(vocabWords.definition, pattern),
          ilike(vocabWords.exampleSentence, pattern),
          ilike(vocabWords.pronunciation, pattern),
          ilike(vocabWords.partOfSpeech, pattern),
          ilike(vocabWords.language, pattern),
          sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${vocabWords.labels}) AS lbl WHERE lbl ILIKE ${pattern})`
        )!
      );
    }
    if (label) {
      conditions.push(sql`${vocabWords.labels}::jsonb @> ${JSON.stringify([label])}::jsonb`);
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // SHAN-515: `id` is the tiebreaker, not decoration. `created_at` is not
    // unique and Postgres promises nothing about the relative order of rows
    // that tie on the ORDER BY key, so page 1 and page 2 are free to place a
    // tied row differently — which silently shows one entry twice and hides
    // another entirely. SHAN-513 fixed this for the keyset endpoints; these
    // limit/offset ones were the two it missed, and they page for real:
    // knowledge/page.tsx and lib/knowledge-api.ts both walk offset 0, 100,
    // 200 … over this route. Rows written in one transaction tie exactly,
    // because Postgres now() is transaction-start time.
    const [entries, countResult] = await Promise.all([
      db
        .select()
        .from(vocabWords)
        .where(where)
        .orderBy(desc(vocabWords.createdAt), desc(vocabWords.id))
        .limit(limit)
        .offset(offset),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(vocabWords)
        .where(where),
    ]);

    const total = countResult[0]?.count ?? 0;

    return c.json({ entries, total, limit, offset });
  } catch (err: any) {
    console.error("[knowledge] GET /entries error:", err.message, err.stack);
    // Don't leak raw DB/driver error text to callers — log it, return generic.
    return c.json({ error: "Internal Server Error" }, 500);
  }
});

// Get a single entry with its connections
knowledgeRoutes.get("/entries/:id", zValidator("param", uuidParamSchema), async (c) => {
  const { id } = c.req.valid("param");
  const [entry] = await db.select().from(vocabWords).where(eq(vocabWords.id, id));
  if (!entry) return c.json({ error: "Entry not found" }, 404);

  const rows = await db
    .select({
      connection: vocabConnections,
      connectedEntry: vocabWords,
    })
    .from(vocabConnections)
    .innerJoin(
      vocabWords,
      sql`${vocabWords.id} = CASE
        WHEN ${vocabConnections.fromWordId} = ${id} THEN ${vocabConnections.toWordId}
        ELSE ${vocabConnections.fromWordId}
      END`
    )
    .where(or(eq(vocabConnections.fromWordId, id), eq(vocabConnections.toWordId, id)));

  const connections = rows.map((r) => r.connection);
  const connectedEntries = rows.map((r) => r.connectedEntry);

  return c.json({ entry, connections, connectedEntries });
});

// Create an entry (optionally AI-enriched, for vocab category). Auth contract
// matches POST /notes per modules/knowledge/CLAUDE.md: anonymous -> 401, PAT
// needs knowledge:write scope. SHAN-312 closed the optionalAuth drift that
// let anonymous callers create rows and trigger enrichWord/postToBilibili.
knowledgeRoutes.post(
  "/entries",
  requireAuth,
  requireScope("knowledge:write"),
  entriesWriteRateLimit,
  zValidator("json", createWordSchema),
  async (c) => {
  const body = c.req.valid("json");
  const userId = c.get("userId") as string;

  const sameKey = (ex: typeof db | Tx) =>
    ex
      .select()
      .from(vocabWords)
      .where(
        and(
          eq(vocabWords.word, body.word),
          eq(vocabWords.language, body.language),
          eq(vocabWords.category, body.category ?? "vocabulary")
        )
      );
  const conflict = (existingEntry: unknown) =>
    c.json(
      { error: `"${body.word}" already exists in ${body.category}/${body.language}`, existingEntry },
      409
    );

  const [existing] = await sameKey(db);
  if (existing) return conflict(existing);

  let enriched: Partial<typeof body> = {};
  if (body.autoEnrich !== false && body.category === "vocabulary") {
    try {
      enriched = await enrichWord(body.word, body.language);
    } catch (err) {
      console.error("[knowledge] AI enrichment failed:", err);
    }
  }

  // SHAN-753: the check above is only the cheap early answer. An overlapping
  // create of this card may have committed during the enrichment, so the
  // check that counts runs again under the key lock, beside the insert.
  const result = await withVocabKeyLock(body.word, body.language, async (tx) => {
    const [clash] = await sameKey(tx);
    if (clash) return { clash };
    const [entry] = await tx
      .insert(vocabWords)
      .values({
        word: body.word,
        language: body.language,
        category: body.category ?? "vocabulary",
        definition: body.definition || enriched.definition || null,
        pronunciation: body.pronunciation || enriched.pronunciation || null,
        partOfSpeech: body.partOfSpeech || enriched.partOfSpeech || null,
        exampleSentence: body.exampleSentence || enriched.exampleSentence || null,
        labels: body.labels || enriched.labels || [],
        aiMetadata: body.autoEnrich !== false ? { enrichedAt: new Date().toISOString() } : null,
        createdBy: userId,
      })
      .returning();
    return { entry };
  });
  if ("clash" in result) return conflict(result.clash);
  const { entry } = result;

  // Fire-and-forget: post to Bilibili
  postToBilibili(entry).catch(() => {});

  return c.json({ entry }, 201);
});

// Update an entry
// Same length bounds as createWordSchema (see note there) so the manual
// editor's write-back can't slip an oversized value past zod into a Postgres 500.
const updateWordSchema = z.object({
  word: trimmedRequired(255).optional(),
  language: trimmedRequired(50).optional(),
  category: trimmedRequired(100).optional(),
  definition: trimmedClearable(20000),
  pronunciation: trimmedClearable(255),
  partOfSpeech: trimmedClearable(50),
  exampleSentence: trimmedClearable(2000),
  labels: trimmedLabels(100, 50),
  // Location-memorization technique (SHAN-339): the distinct places this card has
  // been practiced. long_term_memorized is derived server-side, never trusted from
  // the client.
  memorizationLocations: z.array(z.string().max(120)).max(50).optional(),
  // SHAN-556: deltas applied to the row as it stands, under a row lock. The full
  // list above is computed from whatever copy the client loaded, so sending it
  // erased any place practice mode recorded in the meantime.
  addMemorizationLocations: z.array(z.string().max(120)).max(50).optional(),
  removeMemorizationLocations: z.array(z.string().max(120)).max(50).optional(),
}).refine(
  (b) =>
    b.memorizationLocations === undefined ||
    (b.addMemorizationLocations === undefined && b.removeMemorizationLocations === undefined),
  { message: "Send memorizationLocations or the add/remove deltas, not both" }
);

// Manual edit of an entry. Ownership rule mirrors DELETE: caller must be the
// creator, but legacy rows (createdBy IS NULL, predate the column) are editable
// by any signed-in user. Lets the new MarkdownEditor edit-mode in the UI
// safely write back without exposing the row to drive-by vandalism.
// SHAN-566: edit and both deletes need knowledge:write like every other
// knowledge write; without it any PAT, even a reactions-only one, could
// rewrite or wipe its owner's cards.
knowledgeRoutes.put(
  "/entries/:id",
  requireAuth,
  requireScope("knowledge:write"),
  entriesWriteRateLimit,
  zValidator("param", uuidParamSchema),
  zValidator("json", updateWordSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId") as string;
    const body = c.req.valid("json");

    const [existing] = await db
      .select({
        createdBy: vocabWords.createdBy,
        word: vocabWords.word,
        language: vocabWords.language,
        category: vocabWords.category,
      })
      .from(vocabWords)
      .where(eq(vocabWords.id, id));
    if (!existing) return c.json({ error: "Entry not found" }, 404);
    if (existing.createdBy !== null && existing.createdBy !== userId) {
      return c.json({ error: "You can only edit entries you created" }, 403);
    }

    // SHAN-741: a rename takes POST's duplicate rule, or PUT is the way round
    // the 409. Only when the key moves: POST /notes creates same-key cards on
    // purpose (one word from two books), and editing one must still work.
    const word = body.word ?? existing.word;
    const language = body.language ?? existing.language;
    const category = body.category ?? existing.category;
    const keyMoves =
      word !== existing.word || language !== existing.language || category !== existing.category;

    // Derive long_term_memorized from the (normalized) location set — never trust
    // a client-supplied flag. Only touch these columns when the caller sent them.
    const {
      memorizationLocations,
      addMemorizationLocations,
      removeMemorizationLocations,
      ...rest
    } = body;
    const patch: Record<string, unknown> = { ...rest };
    if (memorizationLocations !== undefined) {
      const locations = normalizeLocations(memorizationLocations);
      patch.memorizationLocations = locations;
      patch.longTermMemorized = computeLongTermMemorized(locations);
    }

    const isDelta =
      addMemorizationLocations !== undefined || removeMemorizationLocations !== undefined;
    const applyDelta = async (tx: Tx) => {
      // FOR UPDATE serializes this against practice's append (vocab-srs-repo),
      // which takes the same lock, so neither can write from a stale read.
      const [row] = await tx
        .select({ locations: vocabWords.memorizationLocations })
        .from(vocabWords)
        .where(eq(vocabWords.id, id))
        .for("update");
      if (!row) return [];
      const locations = applyLocationDelta(
        row.locations,
        addMemorizationLocations,
        removeMemorizationLocations
      );
      const set = {
        ...patch,
        memorizationLocations: locations,
        longTermMemorized: computeLongTermMemorized(locations),
      };
      return tx
        .update(vocabWords)
        .set({ ...set, updatedAt: vocabEditStamp(set) })
        .where(eq(vocabWords.id, id))
        .returning();
    };
    // Inside the key lock's transaction when a rename passes one in.
    const write = (tx?: Tx) =>
      isDelta
        ? tx
          ? applyDelta(tx)
          : db.transaction(applyDelta)
        : (tx ?? db)
            .update(vocabWords)
            .set({ ...patch, updatedAt: vocabEditStamp(patch) })
            .where(eq(vocabWords.id, id))
            .returning();

    let updated;
    if (keyMoves) {
      // SHAN-753: under the key lock, so a create of the target key can't
      // land between this check and the rename.
      const result = await withVocabKeyLock(word, language, async (tx) => {
        const [clash] = await tx
          .select()
          .from(vocabWords)
          .where(
            and(
              eq(vocabWords.word, word),
              eq(vocabWords.language, language),
              eq(vocabWords.category, category),
              ne(vocabWords.id, id)
            )
          );
        if (clash) return { clash };
        const [row] = await write(tx);
        return { row };
      });
      if ("clash" in result) {
        return c.json(
          { error: `"${word}" already exists in ${category}/${language}`, existingEntry: result.clash },
          409
        );
      }
      updated = result.row;
    } else {
      [updated] = await write();
    }

    if (!updated) return c.json({ error: "Entry not found" }, 404);
    return c.json({ entry: updated });
  }
);

// Delete an entry. Ownership rule: caller must be the creator. Legacy entries
// (createdBy IS NULL, predate this column) are deletable by any authed user —
// single-user app, no one else exists to lay claim.
knowledgeRoutes.delete("/entries/:id", requireAuth, requireScope("knowledge:write"), entriesWriteRateLimit, zValidator("param", uuidParamSchema), async (c) => {
  const { id } = c.req.valid("param");
  const userId = c.get("userId") as string;

  const [existing] = await db
    .select({ createdBy: vocabWords.createdBy })
    .from(vocabWords)
    .where(eq(vocabWords.id, id));
  if (!existing) return c.json({ error: "Entry not found" }, 404);
  if (existing.createdBy !== null && existing.createdBy !== userId) {
    return c.json({ error: "You can only delete entries you created" }, 403);
  }

  const [deleted] = await db.delete(vocabWords).where(eq(vocabWords.id, id)).returning();
  if (!deleted) return c.json({ error: "Entry not found" }, 404);
  return c.json({ ok: true });
});

// Bulk delete. Same ownership rule as single delete. Returns per-id outcome so
// the UI can show which rows were skipped without a second round-trip.
const bulkDeleteSchema = z.object({
  ids: z.array(uuidId()).min(1).max(100),
});

knowledgeRoutes.post("/entries/bulk-delete", requireAuth, requireScope("knowledge:write"), entriesWriteRateLimit, zValidator("json", bulkDeleteSchema), async (c) => {
  const { ids } = c.req.valid("json");
  const userId = c.get("userId") as string;

  const existing = await db
    .select({ id: vocabWords.id, createdBy: vocabWords.createdBy })
    .from(vocabWords)
    .where(inArray(vocabWords.id, ids));

  const existingIds = new Set(existing.map((r) => r.id));
  const notFound = ids.filter((id) => !existingIds.has(id));
  const owned = existing.filter((r) => r.createdBy === null || r.createdBy === userId);
  const denied = existing.filter((r) => r.createdBy !== null && r.createdBy !== userId).map((r) => r.id);
  const deletableIds = owned.map((r) => r.id);

  if (deletableIds.length === 0) {
    return c.json({ deleted: [], denied, notFound });
  }

  const deletedRows = await db
    .delete(vocabWords)
    .where(inArray(vocabWords.id, deletableIds))
    .returning({ id: vocabWords.id });

  return c.json({ deleted: deletedRows.map((r) => r.id), denied, notFound });
});

// AI-enrich an existing entry
knowledgeRoutes.post("/entries/:id/enrich", requireAuth, requireScope("knowledge:write"), enrichRateLimit, zValidator("param", uuidParamSchema), async (c) => {
  const { id } = c.req.valid("param");
  const userId = c.get("userId") as string;
  const [entry] = await db.select().from(vocabWords).where(eq(vocabWords.id, id));
  if (!entry) return c.json({ error: "Entry not found" }, 404);
  // SHAN-570: enrich rewrites the row, so it takes PUT's ownership rule.
  // Checked before the LLM call so a refused caller spends nothing.
  if (entry.createdBy !== null && entry.createdBy !== userId) {
    return c.json({ error: "You can only enrich entries you created" }, 403);
  }

  try {
    const enriched = await enrichWord(entry.word, entry.language);
    const [updated] = await db
      .update(vocabWords)
      .set(enrichPatch(enriched))
      .where(eq(vocabWords.id, id))
      .returning();

    return c.json({ entry: updated });
  } catch (err: any) {
    console.error("[knowledge] enrich error:", err.message, err.stack);
    // Never leak raw err.message — it can carry Postgres/driver internals or
    // Anthropic API error bodies. Match the SHAN-343 POST /notes contract:
    // surface LLM-chain exhaustion as a safe 502 so callers can retry, and
    // fold everything else into a generic 500.
    if (err?.message?.includes("All LLM providers failed")) {
      return c.json(
        { error: "Language model providers are temporarily unavailable. Please retry." },
        502
      );
    }
    return c.json({ error: "Enrichment failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Connections CRUD
// ---------------------------------------------------------------------------

const createConnectionSchema = z.object({
  fromWordId: uuidId(),
  toWordId: uuidId(),
  connectionType: z.enum(["synonym", "antonym", "related", "translation", "root"]),
  // SHAN-412: short free-text annotation on a connection, inserted into the
  // shared vocab_connections.note text column. Bound it to match vocabulary
  // (SHAN-401) so a knowledge:write PAT can't push a runaway payload.
  // SHAN-433: trim + drop a whitespace-only note so it inserts as absent.
  note: trimmedOptional(1000),
});

knowledgeRoutes.get("/connections", zValidator("query", wordIdQuerySchema), async (c) => {
  const { wordId } = c.req.valid("query");

  const connections = await db
    .select()
    .from(vocabConnections)
    .where(or(eq(vocabConnections.fromWordId, wordId), eq(vocabConnections.toWordId, wordId)));

  return c.json({ connections });
});

knowledgeRoutes.post("/connections", requireAuth, requireScope("knowledge:write"), entriesWriteRateLimit, zValidator("json", createConnectionSchema), async (c) => {
  const body = c.req.valid("json");
  const userId = c.get("userId") as string;

  if (body.fromWordId === body.toWordId) {
    return c.json({ error: "Cannot connect an entry to itself" }, 400);
  }

  const existing = await db
    .select({ id: vocabWords.id, createdBy: vocabWords.createdBy })
    .from(vocabWords)
    .where(inArray(vocabWords.id, [body.fromWordId, body.toWordId]));
  const foundIds = new Set(existing.map((r) => r.id));
  if (!foundIds.has(body.fromWordId)) {
    return c.json({ error: `Word not found: ${body.fromWordId}` }, 404);
  }
  if (!foundIds.has(body.toWordId)) {
    return c.json({ error: `Word not found: ${body.toWordId}` }, 404);
  }

  // Same rule as /api/vocabulary/connections (SHAN-426), which writes this
  // same table: the caller must own both entries; legacy rows (createdBy IS
  // NULL) stay connectable by any authed user.
  for (const row of existing) {
    if (row.createdBy !== null && row.createdBy !== userId) {
      return c.json({ error: "You can only connect entries you created" }, 403);
    }
  }

  try {
    const [connection] = await db
      .insert(vocabConnections)
      .values(body)
      .returning();

    return c.json({ connection }, 201);
  } catch (err: any) {
    if (err.code === "23505") {
      return c.json({ error: "This connection already exists" }, 409);
    }
    throw err;
  }
});

knowledgeRoutes.delete("/connections/:id", requireAuth, requireScope("knowledge:write"), entriesWriteRateLimit, zValidator("param", uuidParamSchema), async (c) => {
  const { id } = c.req.valid("param");
  const userId = c.get("userId") as string;

  // A connection has no owner of its own; it inherits from the two entries it
  // links, same as POST above.
  const [connection] = await db
    .select({ fromWordId: vocabConnections.fromWordId, toWordId: vocabConnections.toWordId })
    .from(vocabConnections)
    .where(eq(vocabConnections.id, id));
  if (!connection) return c.json({ error: "Connection not found" }, 404);

  const words = await db
    .select({ createdBy: vocabWords.createdBy })
    .from(vocabWords)
    .where(inArray(vocabWords.id, [connection.fromWordId, connection.toWordId]));
  for (const word of words) {
    if (word.createdBy !== null && word.createdBy !== userId) {
      return c.json({ error: "You can only delete connections between entries you created" }, 403);
    }
  }

  const [deleted] = await db.delete(vocabConnections).where(eq(vocabConnections.id, id)).returning();
  if (!deleted) return c.json({ error: "Connection not found" }, 404);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Utility: list all distinct labels and languages
// ---------------------------------------------------------------------------

knowledgeRoutes.get("/labels", async (c) => {
  const result = await db.execute(
    sql`SELECT DISTINCT jsonb_array_elements_text(labels) AS label FROM vocab_words ORDER BY label`
  );
  const labels = (result.rows as { label: string }[]).map((r) => r.label);
  return c.json({ labels });
});

// SHAN-485: the distinct memorization locations across every card, so the browse
// UI can offer a location filter without paging the whole collection first.
// Deduped case-insensitively (first-seen casing wins) to match how the card
// editor normalizes locations.
knowledgeRoutes.get("/locations", async (c) => {
  const result = await db.execute(
    sql`SELECT DISTINCT ON (lower(loc)) loc AS location
        FROM vocab_words,
             LATERAL jsonb_array_elements_text(coalesce(memorization_locations, '[]'::jsonb)) AS loc
        ORDER BY lower(loc)`
  );
  const locations = (result.rows as { location: string }[]).map((r) => r.location);
  return c.json({ locations });
});

knowledgeRoutes.get("/languages", async (c) => {
  const result = await db
    .selectDistinct({ language: vocabWords.language })
    .from(vocabWords)
    .orderBy(vocabWords.language);
  return c.json({ languages: result.map((r) => r.language) });
});

// ---------------------------------------------------------------------------
// Comments per knowledge entry (wiki-style thread, 1-level replies, no reactions)
// ---------------------------------------------------------------------------

const commentBody = z.object({
  // SHAN-433: trim before min(1) so a whitespace-only comment is a 400 rather
  // than a blank thread post.
  content: trimmedRequired(10_000),
  parent_comment_id: uuidId().optional(),
});
const commentEditBody = z.object({ content: trimmedRequired(10_000) });

knowledgeRoutes.get(
  "/entries/:id/comments",
  optionalAuth,
  zValidator("param", uuidParamSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const [entry] = await db
      .select({ id: vocabWords.id })
      .from(vocabWords)
      .where(eq(vocabWords.id, id))
      .limit(1);
    if (!entry) return c.json({ error: "Entry not found" }, 404);
    const comments = await listKnowledgeComments(id);
    return c.json({ comments });
  }
);

knowledgeRoutes.post(
  "/entries/:id/comments",
  requireAuth,
  requireScope("comments:write"),
  commentsWriteRateLimit,
  zValidator("param", uuidParamSchema),
  zValidator("json", commentBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const [entry] = await db
      .select({ id: vocabWords.id })
      .from(vocabWords)
      .where(eq(vocabWords.id, id))
      .limit(1);
    if (!entry) return c.json({ error: "Entry not found" }, 404);
    const { content, parent_comment_id } = c.req.valid("json");
    // SHAN-574: only a top-level comment on this entry can take a reply.
    if (parent_comment_id) {
      const parent = await getKnowledgeComment(parent_comment_id);
      if (!parent || parent.entryId !== id || parent.parentCommentId !== null) {
        return c.json({ error: "parent_comment_id must be a top-level comment on this entry" }, 400);
      }
    }
    const comment = await createKnowledgeComment({
      entryId: id,
      authorId: userId,
      content,
      parentCommentId: parent_comment_id,
    });
    return c.json({ comment }, 201);
  }
);

knowledgeRoutes.patch(
  "/comments/:id",
  requireAuth,
  requireScope("comments:write"),
  commentsWriteRateLimit,
  zValidator("param", uuidParamSchema),
  zValidator("json", commentEditBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const updated = await updateKnowledgeComment(id, userId, c.req.valid("json").content);
    if (!updated) return c.json({ error: "Not found or not author" }, 404);
    return c.json({ comment: updated });
  }
);

knowledgeRoutes.delete(
  "/comments/:id",
  requireAuth,
  requireScope("comments:write"),
  commentsWriteRateLimit,
  zValidator("param", uuidParamSchema),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const ok = await deleteKnowledgeComment(id, userId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found or not authorized" }, 404);
  }
);

// SHAN-575: recite (POST /recite/deck, POST /entries/:id/recite). Its own file
// because it is its own feature; mounted at the root so both paths read as
// part of this API.
knowledgeRoutes.route("/", reciteRoutes);
