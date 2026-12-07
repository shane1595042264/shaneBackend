import { Hono } from "hono";
import { zValidator } from "@/modules/shared/zod-validator";
import { z } from "zod";
import { and, desc, eq, sql, type AnyColumn } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db } from "@/db/client";
import { loanEntries } from "@/db/schema";
import { requireAuth, requireBrowserSession } from "@/modules/auth/middleware";
import { uuidId } from "@/modules/shared/validators";
import { stampIfAnyChanged } from "@/modules/shared/edit-stamp";
import { encodeKeysetCursor, keysetBefore, keysetCursorParam, parseKeysetCursor } from "@/modules/shared/keyset";

type AuthEnv = { Variables: { userId: string } };
export const loansRoutes = new Hono<AuthEnv>();

// Loans has no PAT scope of its own, so requireAuth alone let any token, whatever
// it was minted for, read and rewrite the ledger (SHAN-601). Browser only.
loansRoutes.use("*", requireAuth, requireBrowserSession("Loans"));

const idParamSchema = z.object({
  id: uuidId(),
});

// Amount accepted as string OR number on input; persisted as text to preserve
// decimal precision (same approach as rng_decisions.price). Reject negatives
// and require ≤ 2 decimal places to keep currency math sane. Cap the integer
// part at 13 digits (up to ~10 trillion): the value is stored as text but
// serialize() returns Number(row.amount) and the frontend who-owes totals run
// Number() math, so anything past Number.MAX_SAFE_INTEGER (~9e15) would be
// silently rounded. 13 digits keeps every amount (and their sums) exact to the
// cent while staying far above any real personal loan — oversized input 400s
// instead of corrupting the ledger.
const amountSchema = z
  .union([z.string(), z.number()])
  .transform((v) => (typeof v === "number" ? v.toString() : v.trim()))
  .refine((s) => /^\d{1,13}(\.\d{1,2})?$/.test(s), { message: "amount must be a non-negative decimal with up to 13 integer digits and up to 2 fractional digits" });

// "owed_to_me" = someone borrowed from Shane (default/legacy); "i_owe" = Shane
// owes someone else.
const directionSchema = z.enum(["owed_to_me", "i_owe"]);

// ISO 4217 shape: exactly three alphabetic characters, normalized to uppercase.
// Rejects junk like "123", "$$$", or "us " (3 chars with a space) that a bare
// .length(3) would let through into the ledger, and stores "usd" as "USD".
const currencySchema = z
  .string()
  .length(3)
  .regex(/^[A-Za-z]{3}$/, "currency must be a 3-letter ISO 4217 code")
  .transform((s) => s.toUpperCase());

// JPY, KRW, ISK and the other zero-decimal currencies have no minor unit, and
// the who-owes page formats with Intl, which rounds them to whole units: a JPY
// 1000.50 loan was stored as typed and shown as ¥1,001 (SHAN-730). So the
// fraction an amount may carry comes from the currency, capped at the 2 the
// ledger keeps. Trailing zeros ("1000.00") change nothing and stay allowed.
function currencyDecimals(currency: string): number {
  try {
    const digits = new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits;
    return Math.min(2, digits ?? 2);
  } catch {
    return 2;
  }
}

function amountFitsCurrency(amount: string, currency: string): boolean {
  const fraction = (amount.split(".")[1] ?? "").replace(/0+$/, "");
  return fraction.length <= currencyDecimals(currency);
}

function minorUnitMessage(currency: string): string {
  return `${currency} has no minor unit, so the amount must be a whole number`;
}

// borrowerName is the person's identity rendered in the who-owes ledger
// (SHAN-422), so a whitespace-only value must not slip through as a blank row.
// .trim() BEFORE .min(1) rejects "   " up front AND strips incidental padding
// from a real name before persisting — same ordering documented in
// trip-groups/routes.ts (SHAN-427). description is trimmed for the same reason
// (leading/trailing whitespace stored as noise); it stays optional/nullable.
const createSchema = z.object({
  borrowerName: z.string().trim().min(1).max(255),
  amount: amountSchema,
  currency: currencySchema.optional(),
  description: z.string().trim().max(2000).optional().nullable(),
  direction: directionSchema.optional(),
}).superRefine((d, ctx) => {
  const currency = d.currency ?? "USD";
  if (!amountFitsCurrency(d.amount, currency)) {
    ctx.addIssue({ code: "custom", path: ["amount"], message: minorUnitMessage(currency) });
  }
});

// Opt-in keyset pagination for the list endpoint. Both optional, so a bare
// GET /api/loans keeps returning the full list (nextCursor null). Mirrors the
// trips list contract (SHAN-335).
const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  // Cursor is the compound keyset cursor (`<iso>_<id>`) that nextCursor emits
  // — see modules/shared/keyset.ts. The shape is validated here so a malformed
  // cursor is a 400 rather than a silent page 1; bare ISO cursors minted
  // before SHAN-513 still parse.
  cursor: keysetCursorParam.optional(),
});

const patchSchema = z
  .object({
    borrowerName: z.string().trim().min(1).max(255).optional(),
    amount: amountSchema.optional(),
    currency: currencySchema.optional(),
    description: z.string().trim().max(2000).optional().nullable(),
    status: z.enum(["outstanding", "repaid"]).optional(),
    direction: directionSchema.optional(),
  })
  .refine((d) => Object.keys(d).length > 0, { message: "no fields to update" });

function serialize(row: typeof loanEntries.$inferSelect) {
  return {
    id: row.id,
    userId: row.userId,
    borrowerName: row.borrowerName,
    amount: Number(row.amount),
    currency: row.currency,
    description: row.description,
    status: row.status,
    direction: row.direction,
    repaidAt: row.repaidAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * GET /api/loans — the signed-in user's ledger, newest first.
 *
 * Opt-in keyset pagination: pass ?limit=N (1..100) and optionally
 * ?cursor=<the nextCursor from the previous page>. With no params the full
 * list is returned and nextCursor is null (legacy behavior). When a full page
 * (length === limit) comes back, nextCursor encodes the last row's createdAt
 * and id so the next page can't skip a tie.
 */
loansRoutes.get("/", zValidator("query", listQuery), async (c) => {
  const userId = c.get("userId");
  const { limit, cursor } = c.req.valid("query");

  const conditions = [eq(loanEntries.userId, userId)];
  const keyset = parseKeysetCursor(cursor);
  if (keyset) conditions.push(keysetBefore(loanEntries.createdAt, loanEntries.id, keyset));

  const query = db
    .select()
    .from(loanEntries)
    .where(and(...conditions))
    .orderBy(desc(loanEntries.createdAt), desc(loanEntries.id));

  const rows = limit ? await query.limit(limit) : await query;
  const last = rows[rows.length - 1];
  const nextCursor =
    limit && rows.length === limit ? encodeKeysetCursor(last.createdAt, last.id) : null;

  return c.json({ entries: rows.map(serialize), nextCursor });
});

loansRoutes.post("/", zValidator("json", createSchema), async (c) => {
  const userId = c.get("userId");
  const body = c.req.valid("json");
  const [row] = await db
    .insert(loanEntries)
    .values({
      userId,
      borrowerName: body.borrowerName,
      amount: body.amount,
      currency: body.currency ?? "USD",
      description: body.description ?? null,
      direction: body.direction ?? "owed_to_me",
    })
    .returning();
  return c.json({ entry: serialize(row) }, 201);
});

loansRoutes.patch(
  "/:id",
  zValidator("param", idParamSchema),
  zValidator("json", patchSchema),
  async (c) => {
    const userId = c.get("userId");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");

    // The read, the checks and the write share one transaction, with the row
    // locked FOR UPDATE. The minor-unit check pairs the patched half with the
    // stored half, so an unlocked read let two tabs each pass: {amount: 10.50}
    // read USD, {currency: JPY} read 10.00, and the row ended up 10.50 JPY
    // (SHAN-737). Under the lock the second request reads the first's result.
    return db.transaction(async (tx) => {
      const [existing] = await tx.select().from(loanEntries).where(eq(loanEntries.id, id)).for("update");
      if (!existing) return c.json({ error: "Not found" }, 404);
      if (existing.userId !== userId) return c.json({ error: "Forbidden" }, 403);

      // Checked against the row as it will be: moving a 10.50 USD loan to JPY
      // breaks the rule as surely as typing 10.50 on a JPY one.
      if (body.amount !== undefined || body.currency !== undefined) {
        const currency = body.currency ?? existing.currency;
        if (!amountFitsCurrency(body.amount ?? existing.amount, currency)) {
          return c.json({ error: minorUnitMessage(currency) }, 400);
        }
      }

      const now = new Date();
      const patch: PgUpdateSetSource<typeof loanEntries> = {};
      if (body.borrowerName !== undefined) patch.borrowerName = body.borrowerName;
      if (body.amount !== undefined) patch.amount = body.amount;
      if (body.currency !== undefined) patch.currency = body.currency;
      if (body.description !== undefined) patch.description = body.description;
      if (body.direction !== undefined) patch.direction = body.direction;
      if (body.status !== undefined) patch.status = body.status;
      // SHAN-769: a patch that repeats the stored values (saving the edit form
      // unchanged, or "mark repaid" on a loan another tab already marked)
      // keeps updatedAt. repaidAt only moves when status does, so the patched
      // columns decide it. The stamp is the same instant repaidAt gets.
      patch.updatedAt = stampIfAnyChanged(
        Object.entries(patch).map(([key, next]): [AnyColumn, unknown] => [
          loanEntries[key as keyof typeof loanEntries] as AnyColumn,
          next,
        ]),
        loanEntries.updatedAt,
        sql`${now}::timestamptz`,
      );
      if (body.status !== undefined) {
        // Stamp repaidAt when transitioning to repaid; clear it on the reverse.
        // The "already repaid?" test runs in SQL against the row being written,
        // not against `existing`: two overlapping "mark repaid" requests both
        // read outstanding, and deciding from that read let the later one move
        // the original repaid date (SHAN-586).
        if (body.status === "repaid") {
          patch.repaidAt = sql`CASE WHEN ${loanEntries.status} = 'repaid' THEN ${loanEntries.repaidAt} ELSE ${now}::timestamptz END`;
        } else {
          patch.repaidAt = null;
        }
      }

      // Scoped by owner as well as id, and a miss is a 404. Before the lock the
      // entry could be deleted between the read above and this write (Who Owes
      // open in two tabs), and serializing the missing row threw a 500
      // (SHAN-586); the guard stays so a miss can never reach serialize().
      const [row] = await tx
        .update(loanEntries)
        .set(patch)
        .where(and(eq(loanEntries.id, id), eq(loanEntries.userId, userId)))
        .returning();
      if (!row) return c.json({ error: "Not found" }, 404);
      return c.json({ entry: serialize(row) });
    });
  },
);

loansRoutes.delete("/:id", zValidator("param", idParamSchema), async (c) => {
  const userId = c.get("userId");
  const { id } = c.req.valid("param");

  const [existing] = await db.select().from(loanEntries).where(eq(loanEntries.id, id));
  if (!existing) return c.json({ error: "Not found" }, 404);
  if (existing.userId !== userId) return c.json({ error: "Forbidden" }, 403);

  await db.delete(loanEntries).where(and(eq(loanEntries.id, id), eq(loanEntries.userId, userId)));
  return c.json({ ok: true });
});
