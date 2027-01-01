import { Hono } from "hono";
import { zValidator } from "@/modules/shared/zod-validator";
import { z } from "zod";
import { db } from "@/db/client";
import { rngDecisions, rngBanList } from "@/db/schema";
import { desc, gt, eq, and } from "drizzle-orm";
import { scrapeProductUrl } from "./scraper";
import { classifyProduct } from "./classifier";
import { generateText } from "@/modules/shared/llm";
import { calculateThreshold, rollD20, determineVerdict } from "./engine";
import { createLinkToken, exchangePublicToken, getCurrentBalance, getLastMonthSpend, isPlaidConfigured } from "./plaid";
import { requireAuth, requireBrowserSession, requireScope } from "@/modules/auth/middleware";
import { createPaidRateLimit } from "@/modules/shared/rate-limit";
import { PaidBudgetError } from "@/modules/shared/paid-budget";
import { requireSiteOwner } from "@/modules/auth/site-owner";
import { trimmedOptional } from "@/modules/shared/validators";
import { httpUrlSchema } from "@/modules/shared/outbound-url";
import { encodeKeysetCursor, keysetBefore, keysetCursorParam, parseKeysetCursor } from "@/modules/shared/keyset";

type AuthEnv = { Variables: { userId: string } };
export const rngRoutes = new Hono<AuthEnv>();

// All RNG routes require authentication
rngRoutes.use("*", requireAuth);

// SHAN-732: a PAT needs entries:write for everything else here. /budget hands
// back the live bank balance and /history every past price and balance, and a
// denied evaluate bans a category for 30 days, so requireAuth alone let a
// reactions-only token read the owner's finances and write their ledger. Same
// scope tea entries (SHAN-605) and skincare (SHAN-694) take. JWTs bypass.
const rngScope = requireScope("entries:write");

// Per-account limits, browser sessions included: both spend the owner's money.
// evaluate fires the LLM (classifyProduct on URL scrape OR generateText on
// manual input) on every request, so it gets the tight bucket — mirrors
// vocabulary-enrich. The plaid bucket covers /budget (read-on-render, hits
// accountsBalanceGet uncached per plaid.ts); the link-token + exchange setup
// routes are browser-only (SHAN-594), so no PAT ever reaches them.
const evaluateRateLimit = createPaidRateLimit({
  bucket: "rng-capitalist-evaluate",
  limitPerMinute: 10,
  limitPerDay: 50,
});
const plaidRateLimit = createPaidRateLimit({
  bucket: "rng-capitalist-plaid",
  limitPerMinute: 10,
  limitPerDay: 200,
});

// Server-side URL guard. The route is auth-gated, but the URL is fed straight
// into the scraper's fetch, so format and protocol are enforced here, not in
// the browser. The scraper's safeFetch then refuses private hosts (SHAN-582).
const evaluateUrlSchema = httpUrlSchema;

// SHAN-423: bare z.number() only rejects NaN — it accepts Infinity and
// arbitrarily large finite values. These fields flow into .toFixed(2) and are
// persisted to the TEXT columns rng_decisions.price / balance_at_time /
// remaining_budget, so an Infinity (JSON 1e309 parses to Infinity) or huge
// finite value silently corrupts the ledger and returns price: null. Cap them:
// .finite() rejects Infinity; $1B ceiling is generous for a personal
// purchase-decision tool while preventing precision/overflow abuse. price and
// last_month_spend can't be negative; balance can (overdraft).
const MONEY_MAX = 1_000_000_000;
export const evaluateSchema = z.object({
  url: evaluateUrlSchema.optional(),
  // SHAN-434: trim so a whitespace-only product_name reads as "not provided"
  // (undefined) — it then fails the url-or-name+price refine below instead of
  // being persisted / shipped to the LLM classifier as blank garbage.
  product_name: trimmedOptional(500),
  price: z.number().finite().nonnegative().max(MONEY_MAX).optional(),
  override_balance: z.number().finite().min(-MONEY_MAX).max(MONEY_MAX).optional(),
  override_last_month_spend: z.number().finite().nonnegative().max(MONEY_MAX).optional(),
}).refine((d) => d.url || (d.product_name && d.price), {
  message: "Provide either a URL or product_name + price",
});

rngRoutes.post("/evaluate", rngScope, evaluateRateLimit, zValidator("json", evaluateSchema), async (c) => {
  const body = c.req.valid("json");
  const userId = c.get("userId");

  let classified: { productName: string; price: number; genericCategory: string; isEntertainment: boolean };
  let avatarUrl: string | null = null;
  const url = body.url || null;

  if (body.product_name && body.price) {
    // Manual input — classify by name only
    const result = await generateText({
      system: "You classify products. Return ONLY valid JSON.",
      prompt: `Classify this product:
Name: "${body.product_name}"
Price: $${body.price}

Return JSON: {"generic_category":"...","is_entertainment":true/false}
generic_category: short 1-3 word category (e.g., "sex toy", "gaming console")
is_entertainment: true if entertainment/luxury/want, false if necessity`,
      model: "claude-haiku-4-5-20251001",
      maxTokens: 128,
    });
    const cleaned = result.text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
    let parsed: any;
    try {
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
    } catch {
      parsed = { generic_category: "unknown", is_entertainment: true };
    }
    classified = {
      productName: body.product_name,
      price: body.price,
      genericCategory: (parsed.generic_category || "unknown").toLowerCase(),
      isEntertainment: parsed.is_entertainment !== false,
    };
  } else {
    // URL scrape + AI classify
    let scraped;
    try {
      scraped = await scrapeProductUrl(body.url!);
      avatarUrl = scraped.ogImage;
    } catch (err: any) {
      // Never leak raw err.message — scraper failures carry network/driver
      // internals (getaddrinfo ENOTFOUND, target host, etc.). Log the real
      // error; return a safe, actionable message. Keep needs_manual so the
      // frontend still offers the manual-entry fallback (lib/rng-api.ts).
      console.error("[rng] scrapeProductUrl error:", err?.message, err?.stack);
      return c.json({ error: "Could not fetch that URL. Please enter the product details manually.", needs_manual: true }, 400);
    }

    try {
      classified = await classifyProduct(scraped.html);
    } catch (err: any) {
      if (err instanceof PaidBudgetError) throw err;
      // classifyProduct routes through the shared LLM chain, whose exhaustion
      // error embeds upstream API bodies ("All LLM providers failed. Anthropic:
      // ...; Groq: ..."). Log it, surface a generic message, keep needs_manual.
      console.error("[rng] classifyProduct error:", err?.message, err?.stack);
      return c.json({ error: "Could not analyze that product automatically. Please enter the details manually.", needs_manual: true }, 400);
    }

    // If AI returned price 0 or negative, the scrape likely failed (CAPTCHA, blocked, etc.)
    // SHAN-749: the scraped price gets the manual path's rule too. A string
    // reply like "$349.99" is NaN, which slips past <= 0 and 500s on the
    // integer threshold insert; Infinity or a price over MONEY_MAX would be
    // stored in the ledger the SHAN-423 cap protects.
    if (!Number.isFinite(classified.price) || classified.price <= 0 || classified.price > MONEY_MAX) {
      return c.json({
        error: "Could not determine the product price from this page. Please enter the details manually.",
        needs_manual: true,
      }, 400);
    }
  }

  // Use manual overrides if provided, otherwise fetch from Plaid
  const balance = body.override_balance ?? await getCurrentBalance(userId);
  const lastMonthSpend = body.override_last_month_spend ?? await getLastMonthSpend(userId);
  if (balance === null || lastMonthSpend === null) {
    return c.json({ error: "Bank not connected and no manual override provided." }, 400);
  }
  const remainingBudget = balance - lastMonthSpend;
  const activeBan = await db.select().from(rngBanList).where(and(gt(rngBanList.expiresAt, new Date()), eq(rngBanList.userId, userId))).then((bans) => bans.find((b) => b.genericCategory === classified.genericCategory));
  const isBanned = !!activeBan;
  const threshold = classified.isEntertainment ? calculateThreshold(classified.price, remainingBudget) : null;
  const roll = classified.isEntertainment && !isBanned && threshold !== null && threshold > 0 && threshold <= 20 ? rollD20() : null;
  const verdict = determineVerdict({ isEntertainment: classified.isEntertainment, isBanned, threshold: threshold ?? 0, roll: roll ?? 0 });
  const [decision] = await db.insert(rngDecisions).values({
    userId, url, productName: classified.productName, price: String(classified.price.toFixed(2)),
    genericCategory: classified.genericCategory, isEntertainment: classified.isEntertainment,
    avatarUrl, balanceAtTime: String(balance.toFixed(2)),
    remainingBudget: String(remainingBudget.toFixed(2)), threshold, roll, result: verdict,
  }).returning();
  let bannedUntil: string | null = null;
  if (verdict === "denied") {
    const expiresAt = new Date(); expiresAt.setDate(expiresAt.getDate() + 30);
    await db.insert(rngBanList).values({ userId, genericCategory: classified.genericCategory, expiresAt, sourceDecisionId: decision.id });
    bannedUntil = expiresAt.toISOString();
  }
  if (verdict === "banned" && activeBan) bannedUntil = activeBan.expiresAt.toISOString();
  return c.json({
    product_name: classified.productName, price: classified.price, generic_category: classified.genericCategory,
    is_entertainment: classified.isEntertainment, avatar_url: avatarUrl, balance, last_month_spend: lastMonthSpend,
    remaining_budget: remainingBudget, threshold, roll, result: verdict, banned_until: bannedUntil,
  });
});

rngRoutes.get("/budget", rngScope, plaidRateLimit, async (c) => {
  const userId = c.get("userId");
  const balance = await getCurrentBalance(userId);
  const lastMonthSpend = await getLastMonthSpend(userId);
  return c.json({ connected: balance !== null, balance, last_month_spend: lastMonthSpend, remaining_budget: balance !== null && lastMonthSpend !== null ? balance - lastMonthSpend : null });
});

// Opt-in keyset pagination: pass ?limit=N (1..100) and optionally
// ?cursor=<the nextCursor from the previous page>. With no
// params the endpoint returns the latest 100 (legacy behavior) and nextCursor
// is null — the frontend (rng-api.ts fetchHistory) reads only .decisions and
// passes no params, so it is unaffected. Malformed params 400 via zValidator.
// Mirrors the tea-entries/loans/trips list contract (SHAN-335/336).
export const historyQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  // Cursor is the compound keyset cursor (`<iso>_<id>`) that nextCursor emits
  // — see modules/shared/keyset.ts. The shape is validated here so a malformed
  // cursor is a 400 rather than a silent page 1; bare ISO cursors minted
  // before SHAN-513 still parse.
  cursor: keysetCursorParam.optional(),
});

rngRoutes.get("/history", rngScope, zValidator("query", historyQuerySchema), async (c) => {
  const userId = c.get("userId");
  const { limit, cursor } = c.req.valid("query");
  const conditions = [eq(rngDecisions.userId, userId)];
  const keyset = parseKeysetCursor(cursor);
  if (keyset) conditions.push(keysetBefore(rngDecisions.createdAt, rngDecisions.id, keyset));
  const rows = await db
    .select()
    .from(rngDecisions)
    .where(and(...conditions))
    .orderBy(desc(rngDecisions.createdAt), desc(rngDecisions.id))
    .limit(limit ?? 100);
  const decisions = rows.map((d) => ({
    ...d,
    price: Number(d.price),
    balanceAtTime: d.balanceAtTime ? Number(d.balanceAtTime) : null,
    remainingBudget: d.remainingBudget ? Number(d.remainingBudget) : null,
  }));
  // Only surface a cursor when the caller opted into paging (?limit) and a full
  // page came back — a partial/legacy page means there's nothing more to fetch.
  const last = rows[rows.length - 1];
  const nextCursor =
    limit && rows.length === limit && last?.createdAt
      ? encodeKeysetCursor(last.createdAt, last.id)
      : null;
  return c.json({ decisions, nextCursor });
});

rngRoutes.get("/bans", rngScope, async (c) => {
  const userId = c.get("userId");
  const bans = await db.select().from(rngBanList).where(and(gt(rngBanList.expiresAt, new Date()), eq(rngBanList.userId, userId))).orderBy(desc(rngBanList.expiresAt));
  return c.json({ bans });
});

// Bank linking is browser-only (SHAN-594). exchange inserts a new access token
// and every read uses the newest, so a PAT that could reach these routes could
// swap the owner's bank for its own and steer every budget and verdict.
// Site owner only as well: every link is made on, and billed to, their Plaid
// account.
const bankLinking = requireBrowserSession("Bank linking");

rngRoutes.post("/plaid/link-token", bankLinking, requireSiteOwner, async (c) => {
  if (!isPlaidConfigured()) return c.json({ error: "Plaid not configured" }, 500);
  const userId = c.get("userId");
  const linkToken = await createLinkToken(userId);
  return c.json({ link_token: linkToken });
});

export const exchangeSchema = z.object({ public_token: z.string().max(500) });
rngRoutes.post("/plaid/exchange", bankLinking, requireSiteOwner, zValidator("json", exchangeSchema), async (c) => {
  const userId = c.get("userId");
  const { public_token } = c.req.valid("json");
  await exchangePublicToken(public_token, userId);
  return c.json({ ok: true });
});
