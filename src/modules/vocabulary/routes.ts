import { Hono } from "hono";
import { zValidator } from "@/modules/shared/zod-validator";
import { z } from "zod";
import { db } from "@/db/client";
import { vocabWords, vocabConnections } from "@/db/schema";
import { desc, eq, ne, and, or, ilike, sql, inArray } from "drizzle-orm";
import { enrichWord } from "./ai-enricher";
import { enrichPatch } from "./enrich-patch";
import { withVocabKeyLock, type Tx } from "./key-lock";
import { vocabEditStamp } from "./edit-stamp";
import { requireAuth, requireScope } from "@/modules/auth/middleware";
import { requireSiteOwner } from "@/modules/auth/site-owner";
import { createPATRateLimit, createPaidRateLimit } from "@/modules/shared/rate-limit";
import { likeContains } from "@/modules/shared/like";
import {
  trimmedRequired,
  trimmedOptional,
  trimmedClearable,
  trimmedLabels,
  pageOffset,
  uuidId,
} from "@/modules/shared/validators";

export const vocabularyRoutes = new Hono();

// Two buckets so a noisy enrich loop can't lock out plain CRUD and vice versa.
// Limits mirror the knowledge module's 30/min on cheap writes; enrich is tighter
// because every call hits the Anthropic API (economic-DoS surface — SHAN-310).
const writesRateLimit = createPATRateLimit({
  bucket: "vocabulary-writes",
  limitPerMinute: 30,
});
const enrichRateLimit = createPaidRateLimit({
  bucket: "vocabulary-enrich",
  limitPerMinute: 10,
  limitPerDay: 200,
});
// A new word is enriched by the model unless the caller turns that off. Same
// budget as POST /api/knowledge/entries, which makes the same card.
const createAiLimit = createPaidRateLimit({ bucket: "card-create-ai", limitPerMinute: 30, limitPerDay: 500 });

const uuidParamSchema = z.object({
  id: uuidId("Invalid UUID"),
});

// SHAN-415: bound filter params (mirrors the knowledge module's wordsQuerySchema
// exactly — both query the same vocabWords table). `search` drives an ILIKE
// %pattern% and `label` a jsonb containment check, so an unbounded value is a
// wildcard-scan / large-blob DoS surface. Additive: no .min(), realistic
// filters are well under the caps; oversized values 400 before touching the DB.
const wordsQuerySchema = z.object({
  language: z.string().max(100).optional(),
  label: z.string().max(100).optional(),
  search: z.string().max(255).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  // SHAN-529: bounded, in lockstep with the knowledge module's identical query
  // over the same table — both fed Postgres an OFFSET it could not parse.
  offset: pageOffset,
});

const wordIdQuerySchema = z.object({
  wordId: uuidId("Invalid UUID"),
});

// ---------------------------------------------------------------------------
// Words CRUD
// ---------------------------------------------------------------------------

// SHAN-401: bounds mirror the knowledge module's createWordSchema exactly
// (knowledge/routes.ts) — both write the same vocabWords columns, so the caps
// must match or the two paths disagree on what's storable. Without them a PAT
// agent or client regression can POST multi-MB blobs per row (storage-abuse /
// payload-DoS) that today land as silent DB writes or 500s instead of a 400.
// Additive: every previously-valid word is well under these limits.
const createWordSchema = z.object({
  word: trimmedRequired(255),
  language: trimmedRequired(50),
  definition: trimmedOptional(20000),
  pronunciation: trimmedOptional(255),
  partOfSpeech: trimmedOptional(50),
  exampleSentence: trimmedOptional(2000),
  labels: trimmedLabels(100, 50),
  autoEnrich: z.boolean().optional(),
});

// List words with optional filters
vocabularyRoutes.get("/words", zValidator("query", wordsQuerySchema), async (c) => {
  try {
    const { language, label, search, limit, offset } = c.req.valid("query");

    const conditions = [];
    if (language) conditions.push(eq(vocabWords.language, language));
    // SHAN-545: `likeContains` escapes the LIKE metacharacters. Interpolating
    // the raw term let a search for "_" or "%" return the whole table.
    if (search) conditions.push(ilike(vocabWords.word, likeContains(search)));
    if (label) {
      conditions.push(sql`${vocabWords.labels}::jsonb @> ${JSON.stringify([label])}::jsonb`);
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // SHAN-425: return `total` alongside the page so clients can render
    // "showing N of M" / compute page count. Mirrors the knowledge module's
    // GET /entries exactly (same vocabWords table) — the two CRUD paths had
    // disagreed on response shape. Parallel count query over the same WHERE.
    // SHAN-515: same compound ordering as the knowledge module's GET /entries
    // — same table, same limit/offset paging, so the two must agree or a word
    // read through this route lands on a different page than the same row read
    // through the other. See the comment there for why a bare `created_at`
    // ORDER BY can duplicate and drop rows across pages.
    const [words, countResult] = await Promise.all([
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

    return c.json({ words, total, limit, offset });
  } catch (err: any) {
    console.error("[vocabulary] GET /words error:", err.message, err.stack);
    // Don't leak raw DB/driver error text to callers — log it, return generic.
    return c.json({ error: "Internal Server Error" }, 500);
  }
});

// Get a single word with its connections
vocabularyRoutes.get("/words/:id", zValidator("param", uuidParamSchema), async (c) => {
  const { id } = c.req.valid("param");
  const [word] = await db.select().from(vocabWords).where(eq(vocabWords.id, id));
  if (!word) return c.json({ error: "Word not found" }, 404);

  // Single JOIN query: fetch connections with their connected words
  const rows = await db
    .select({
      connection: vocabConnections,
      connectedWord: vocabWords,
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
  const connectedWords = rows.map((r) => r.connectedWord);

  return c.json({ word, connections, connectedWords });
});

// Create a word (optionally AI-enriched).
// Auth: JWT browser session OR PAT with knowledge:write. Same scope as
// knowledge module — these endpoints write the same vocabWords table.
vocabularyRoutes.post(
  "/words",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  writesRateLimit,
  createAiLimit,
  zValidator("json", createWordSchema),
  async (c) => {
    const body = c.req.valid("json");
    const userId = c.get("userId") as string;

    // Check for duplicate word+language
    const sameKey = (ex: typeof db | Tx) =>
      ex
        .select()
        .from(vocabWords)
        .where(and(eq(vocabWords.word, body.word), eq(vocabWords.language, body.language)));
    const conflict = (existingWord: unknown) =>
      c.json({ error: `"${body.word}" already exists in ${body.language}`, existingWord }, 409);

    const [existing] = await sameKey(db);
    if (existing) return conflict(existing);

    let enriched: Partial<typeof body> = {};
    if (body.autoEnrich !== false) {
      try {
        enriched = await enrichWord(body.word, body.language);
      } catch (err) {
        console.error("[vocabulary] AI enrichment failed:", err);
      }
    }

    // SHAN-753: the check above is only the cheap early answer. An overlapping
    // create of this word may have committed during the enrichment, so the
    // check that counts runs again under the key lock, beside the insert.
    const result = await withVocabKeyLock(body.word, body.language, async (tx) => {
      const [clash] = await sameKey(tx);
      if (clash) return { clash };
      const [word] = await tx
        .insert(vocabWords)
        .values({
          word: body.word,
          language: body.language,
          definition: body.definition || enriched.definition || null,
          pronunciation: body.pronunciation || enriched.pronunciation || null,
          partOfSpeech: body.partOfSpeech || enriched.partOfSpeech || null,
          exampleSentence: body.exampleSentence || enriched.exampleSentence || null,
          labels: body.labels || enriched.labels || [],
          aiMetadata: body.autoEnrich !== false ? { enrichedAt: new Date().toISOString() } : null,
          createdBy: userId,
        })
        .returning();
      return { word };
    });
    if ("clash" in result) return conflict(result.clash);

    return c.json({ word: result.word }, 201);
  }
);

// Update a word
// SHAN-401: same bounds as createWordSchema above (knowledge-module parity).
const updateWordSchema = z.object({
  word: trimmedRequired(255).optional(),
  language: trimmedRequired(50).optional(),
  definition: trimmedClearable(20000),
  pronunciation: trimmedClearable(255),
  partOfSpeech: trimmedClearable(50),
  exampleSentence: trimmedClearable(2000),
  labels: trimmedLabels(100, 50),
});

// Ownership rule mirrors knowledge module's PUT /entries/:id: caller must be
// the creator, but legacy rows (createdBy IS NULL, predate the column on the
// vocabulary path) are editable by any authed user.
vocabularyRoutes.put(
  "/words/:id",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  writesRateLimit,
  zValidator("param", uuidParamSchema),
  zValidator("json", updateWordSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const userId = c.get("userId") as string;

    const [existing] = await db
      .select({ createdBy: vocabWords.createdBy, word: vocabWords.word, language: vocabWords.language })
      .from(vocabWords)
      .where(eq(vocabWords.id, id));
    if (!existing) return c.json({ error: "Word not found" }, 404);
    if (existing.createdBy !== null && existing.createdBy !== userId) {
      return c.json({ error: "You can only edit words you created" }, 403);
    }

    // SHAN-741: a rename takes POST's duplicate rule, or PUT is the way round
    // the 409. Only when the key moves: an edit that leaves it alone must not
    // trip over duplicates that predate it.
    const word = body.word ?? existing.word;
    const language = body.language ?? existing.language;
    const write = (ex: typeof db | Tx) =>
      ex
        .update(vocabWords)
        .set({ ...body, updatedAt: vocabEditStamp(body) })
        .where(eq(vocabWords.id, id))
        .returning();

    let updated;
    if (word !== existing.word || language !== existing.language) {
      // SHAN-753: under the key lock, so a create of the target key can't
      // land between this check and the rename.
      const result = await withVocabKeyLock(word, language, async (tx) => {
        const [clash] = await tx
          .select()
          .from(vocabWords)
          .where(and(eq(vocabWords.word, word), eq(vocabWords.language, language), ne(vocabWords.id, id)));
        if (clash) return { clash };
        const [row] = await write(tx);
        return { row };
      });
      if ("clash" in result) {
        return c.json({ error: `"${word}" already exists in ${language}`, existingWord: result.clash }, 409);
      }
      updated = result.row;
    } else {
      [updated] = await write(db);
    }

    if (!updated) return c.json({ error: "Word not found" }, 404);
    return c.json({ word: updated });
  }
);

// Delete a word (cascades connections). Same ownership rule as PUT.
vocabularyRoutes.delete(
  "/words/:id",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  writesRateLimit,
  zValidator("param", uuidParamSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId") as string;

    const [existing] = await db
      .select({ createdBy: vocabWords.createdBy })
      .from(vocabWords)
      .where(eq(vocabWords.id, id));
    if (!existing) return c.json({ error: "Word not found" }, 404);
    if (existing.createdBy !== null && existing.createdBy !== userId) {
      return c.json({ error: "You can only delete words you created" }, 403);
    }

    const [deleted] = await db.delete(vocabWords).where(eq(vocabWords.id, id)).returning();
    if (!deleted) return c.json({ error: "Word not found" }, 404);
    return c.json({ ok: true });
  }
);

// AI-enrich an existing word. Separate (tighter) rate-limit bucket because
// every call fires an Anthropic request — the economic-DoS surface SHAN-310
// closed.
vocabularyRoutes.post(
  "/words/:id/enrich",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  enrichRateLimit,
  zValidator("param", uuidParamSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId") as string;
    const [word] = await db.select().from(vocabWords).where(eq(vocabWords.id, id));
    if (!word) return c.json({ error: "Word not found" }, 404);
    // SHAN-570: enrich rewrites the row, so it takes PUT's ownership rule.
    // Checked before the LLM call so a refused caller spends nothing.
    if (word.createdBy !== null && word.createdBy !== userId) {
      return c.json({ error: "You can only enrich words you created" }, 403);
    }

    try {
      const enriched = await enrichWord(word.word, word.language);
      const [updated] = await db
        .update(vocabWords)
        .set(enrichPatch(enriched))
        .where(eq(vocabWords.id, id))
        .returning();

      return c.json({ word: updated });
    } catch (err: any) {
      console.error("[vocabulary] enrich error:", err.message, err.stack);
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
  }
);

// ---------------------------------------------------------------------------
// Connections CRUD
// ---------------------------------------------------------------------------

const createConnectionSchema = z.object({
  fromWordId: uuidId(),
  toWordId: uuidId(),
  connectionType: z.enum(["synonym", "antonym", "related", "translation", "root"]),
  // SHAN-401: short free-text annotation on a connection — bound it so an
  // unbounded text column can't be filled with a runaway payload.
  // SHAN-433: trim + drop a whitespace-only note so it inserts as absent.
  note: trimmedOptional(1000),
});

vocabularyRoutes.get("/connections", zValidator("query", wordIdQuerySchema), async (c) => {
  const { wordId } = c.req.valid("query");

  const connections = await db
    .select()
    .from(vocabConnections)
    .where(or(eq(vocabConnections.fromWordId, wordId), eq(vocabConnections.toWordId, wordId)));

  return c.json({ connections });
});

vocabularyRoutes.post(
  "/connections",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  writesRateLimit,
  zValidator("json", createConnectionSchema),
  async (c) => {
    const body = c.req.valid("json");
    const userId = c.get("userId") as string;

    if (body.fromWordId === body.toWordId) {
      return c.json({ error: "Cannot connect a word to itself" }, 400);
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

    // Ownership: mirror PUT/DELETE /words — the caller must own both words
    // being connected, but legacy rows (createdBy IS NULL) are connectable by
    // any authed user.
    for (const row of existing) {
      if (row.createdBy !== null && row.createdBy !== userId) {
        return c.json({ error: "You can only connect words you created" }, 403);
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
  }
);

vocabularyRoutes.delete(
  "/connections/:id",
  requireAuth,
  requireScope("knowledge:write"),
  requireSiteOwner,
  writesRateLimit,
  zValidator("param", uuidParamSchema),
  async (c) => {
    const { id } = c.req.valid("param");
    const userId = c.get("userId") as string;

    // Load the edge first so we can enforce word-ownership before deleting.
    // A connection has no createdBy of its own — ownership derives from the
    // two words it links (same rule as POST /connections).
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
        return c.json(
          { error: "You can only delete connections between words you created" },
          403
        );
      }
    }

    const [deleted] = await db.delete(vocabConnections).where(eq(vocabConnections.id, id)).returning();
    if (!deleted) return c.json({ error: "Connection not found" }, 404);
    return c.json({ ok: true });
  }
);

// ---------------------------------------------------------------------------
// Utility: list all distinct labels and languages
// ---------------------------------------------------------------------------

vocabularyRoutes.get("/labels", async (c) => {
  const result = await db.execute(
    sql`SELECT DISTINCT jsonb_array_elements_text(labels) AS label FROM vocab_words ORDER BY label`
  );
  const labels = (result.rows as { label: string }[]).map((r) => r.label);
  return c.json({ labels });
});

vocabularyRoutes.get("/languages", async (c) => {
  const result = await db
    .selectDistinct({ language: vocabWords.language })
    .from(vocabWords)
    .orderBy(vocabWords.language);
  return c.json({ languages: result.map((r) => r.language) });
});
