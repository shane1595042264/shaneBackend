import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@/modules/shared/zod-validator";
import { requireAuth, requireScope } from "@/modules/auth/middleware";
import { createPATRateLimit } from "@/modules/shared/rate-limit";
import { httpUrlSchema } from "@/modules/shared/outbound-url";
import { encodeKeysetCursor, keysetCursorParam } from "@/modules/shared/keyset";
import { dropLoneSurrogates, trimmedNullish, uuidId } from "@/modules/shared/validators";
import {
  createHumorEntry,
  deleteHumorEntry,
  getHumorEntry,
  listHumorEntries,
  updateHumorEntry,
  type HumorEntryRow,
  type HumorPatch,
} from "./repo";
import { normalizeHumorUrl, platformForUrl } from "./url";

// Per-PAT 60s rolling write limit; JWT browser sessions bypass. Its own bucket
// so a busy watcher agent cannot lock out the token's other writes.
const humorWriteLimit = createPATRateLimit({ bucket: "humor-write", limitPerMinute: 60 });

type Vars = { Variables: { userId: string | null; tokenScopes: string[] | null } };
export const humorRoutes = new Hono<Vars>();

export const HUMOR_URL_MAX = 2048;
export const HUMOR_NOTE_MAX = 2000;
export const HUMOR_TITLE_MAX = 300;
export const HUMOR_SUMMARY_MAX = 4000;
export const HUMOR_TAGS_MAX = 30;
export const HUMOR_TAG_MAX = 40;
export const HUMOR_ANALYSIS_MAX_BYTES = 64 * 1024;
// Long enough to paste any stored link into the search box and find it.
export const HUMOR_Q_MAX = HUMOR_URL_MAX;

const sourceSchema = z.enum(["bank", "research"]);
const statusSchema = z.enum(["pending", "watched", "failed"]);

// 'YYYY-MM', with a real month.
const trendMonthSchema = z
  .string()
  .regex(/^\d{4}-\d{2}$/, "YYYY-MM")
  .refine((s) => {
    const m = Number(s.slice(5));
    return m >= 1 && m <= 12;
  }, "YYYY-MM");

// http(s) only (javascript:, data:, file: are 400s), then stored in its
// normalized form so the same clip pasted twice is caught by the unique key.
// Normalizing can percent-encode a non-ASCII path, so the cap is re-checked.
const urlSchema = httpUrlSchema.transform((raw, ctx) => {
  const url = normalizeHumorUrl(raw);
  if (url.length > HUMOR_URL_MAX) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "URL too long" });
    return z.NEVER;
  }
  return url;
});

// Each tag trimmed to 1..40 chars; repeats differing only by case collapse to
// the first spelling.
const tagsSchema = z
  .array(z.string().trim().min(1).max(HUMOR_TAG_MAX))
  .max(HUMOR_TAGS_MAX)
  .transform((tags) => {
    const seen = new Set<string>();
    return tags.filter((t) => {
      const key = t.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

// A JSON object (not an array), at most 64 KB serialized. Lone UTF-16
// surrogates are dropped from every string and key on the way through: JSON
// writes them as \udXXX escapes and Postgres rejects those in jsonb, which
// would turn a sloppy truncation into a 500 (SHAN-578).
const analysisSchema = z.record(z.unknown()).transform((value, ctx) => {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "analysis must be plain JSON" });
    return z.NEVER;
  }
  if (Buffer.byteLength(json, "utf8") > HUMOR_ANALYSIS_MAX_BYTES) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "analysis must be at most 64 KB as JSON" });
    return z.NEVER;
  }
  return JSON.parse(json, (_key, v: unknown) => {
    if (typeof v === "string") return dropLoneSurrogates(v);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([k, inner]) => [dropLoneSurrogates(k), inner]),
      );
    }
    return v;
  }) as Record<string, unknown>;
});

const idParam = z.object({ id: uuidId() });

export const humorListQuery = z.object({
  source: sourceSchema.optional(),
  status: statusSchema.optional(),
  // The contract puts no length limit on q and the page's search box has no
  // maxLength, so an over-long search is cut to HUMOR_Q_MAX instead of
  // refused: a 400 here would replace the whole list with an error. The cap
  // still bounds the ILIKE pattern. A cut through an emoji leaves half a
  // surrogate pair, which is dropped (SHAN-578).
  q: z
    .string()
    .trim()
    .transform((s) => dropLoneSurrogates(s.slice(0, HUMOR_Q_MAX)))
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  // `<iso>_<id>` as nextCursor emits it (modules/shared/keyset.ts). A malformed
  // cursor is a 400, never a silent page 1.
  cursor: keysetCursorParam.optional(),
});

export const humorCreateBody = z.object({
  url: urlSchema,
  note: trimmedNullish(HUMOR_NOTE_MAX),
  title: trimmedNullish(HUMOR_TITLE_MAX),
  source: sourceSchema.default("bank"),
  trendMonth: trendMonthSchema.nullish(),
});

export const humorPatchBody = z
  .object({
    // Declared only so a PATCH that tries to change it is refused by name
    // instead of being silently stripped.
    url: z.unknown().optional(),
    note: trimmedNullish(HUMOR_NOTE_MAX),
    title: trimmedNullish(HUMOR_TITLE_MAX),
    source: sourceSchema.optional(),
    trendMonth: trendMonthSchema.nullable().optional(),
    status: statusSchema.optional(),
    summary: trimmedNullish(HUMOR_SUMMARY_MAX),
    tags: tagsSchema.optional(),
    analysis: analysisSchema.nullable().optional(),
    watchedAt: z
      .string()
      .datetime({ offset: true })
      .transform((s) => new Date(s))
      .nullable()
      .optional(),
  })
  .refine((b) => b.url === undefined, {
    message: "url is not editable; delete the entry and add the clip again",
    path: ["url"],
  })
  .refine(
    (b) =>
      b.note !== undefined ||
      b.title !== undefined ||
      b.source !== undefined ||
      b.trendMonth !== undefined ||
      b.status !== undefined ||
      b.summary !== undefined ||
      b.tags !== undefined ||
      b.analysis !== undefined ||
      b.watchedAt !== undefined,
    { message: "At least one field is required" },
  );

function iso(d: Date | string | null | undefined): string | null {
  return d == null ? null : new Date(d).toISOString();
}

export function serializeHumorEntry(row: HumorEntryRow) {
  return {
    id: row.id,
    url: row.url,
    platform: row.platform,
    source: row.source,
    title: row.title ?? null,
    note: row.note ?? null,
    status: row.status,
    summary: row.summary ?? null,
    tags: row.tags ?? [],
    analysis: row.analysis ?? null,
    trendMonth: row.trendMonth ?? null,
    watchedAt: iso(row.watchedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

// Every route, reads included, needs humor:write on a PAT: the bank is private
// and requireAuth alone would let any token read it (the SHAN-694 lesson).
// Browser JWTs bypass scope checks as everywhere. Another user's id is a 404,
// the same as a missing one.

humorRoutes.get(
  "/",
  requireAuth,
  requireScope("humor:write"),
  zValidator("query", humorListQuery),
  async (c) => {
    const userId = c.get("userId") as string;
    const { source, status, q, limit, cursor } = c.req.valid("query");
    const rows = await listHumorEntries(userId, { source, status, q: q || undefined, limit, cursor });
    const last = rows[rows.length - 1];
    const nextCursor =
      rows.length === limit && last ? encodeKeysetCursor(last.createdAt, last.id) : null;
    return c.json({ entries: rows.map(serializeHumorEntry), nextCursor });
  },
);

humorRoutes.get(
  "/:id",
  requireAuth,
  requireScope("humor:write"),
  zValidator("param", idParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const row = await getHumorEntry(id, userId);
    if (!row) return c.json({ error: "Not found" }, 404);
    return c.json(serializeHumorEntry(row));
  },
);

humorRoutes.post(
  "/",
  requireAuth,
  requireScope("humor:write"),
  humorWriteLimit,
  zValidator("json", humorCreateBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const body = c.req.valid("json");
    const result = await createHumorEntry({
      userId,
      url: body.url,
      platform: platformForUrl(body.url),
      source: body.source,
      title: body.title ?? null,
      note: body.note ?? null,
      trendMonth: body.trendMonth ?? null,
    });
    if (result.duplicateId !== undefined) {
      return c.json({ error: "This clip is already in the joke bank", id: result.duplicateId }, 409);
    }
    return c.json(serializeHumorEntry(result.entry), 201);
  },
);

humorRoutes.patch(
  "/:id",
  requireAuth,
  requireScope("humor:write"),
  humorWriteLimit,
  zValidator("param", idParam),
  zValidator("json", humorPatchBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const { url: _url, ...fields } = c.req.valid("json");
    const patch: HumorPatch = fields;
    const row = await updateHumorEntry(id, userId, patch);
    if (!row) return c.json({ error: "Not found" }, 404);
    return c.json(serializeHumorEntry(row));
  },
);

humorRoutes.delete(
  "/:id",
  requireAuth,
  requireScope("humor:write"),
  humorWriteLimit,
  zValidator("param", idParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const ok = await deleteHumorEntry(id, userId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  },
);
