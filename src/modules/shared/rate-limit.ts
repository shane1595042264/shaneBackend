import { createMiddleware } from "hono/factory";
import { withPayer } from "./paid-budget";

type BucketState = Map<string, { count: number; windowStart: number }>;
const buckets = new Map<string, BucketState>();

const WINDOW_MS = 60_000;

interface Options {
  limitPerMinute: number;
  bucket: string;
}

export function createPATRateLimit(opts: Options) {
  // Untyped Variables so inline dispatch from richer Envs (AuthVars) type-checks; tokenId runtime contract lives in auth middleware.
  return createMiddleware(
    async (c, next) => {
      const tokenId = c.get("tokenId" as never) as string | null;
      if (!tokenId) {
        // JWT or anonymous — no PAT, no per-token limit.
        await next();
        return;
      }

      // Look up the bucket per request, not at factory time. If __resetRateLimitBuckets
      // ran (test isolation), the outer Map's inner Maps were cleared in place — but
      // accessing through the outer Map each call also lets a freshly-created bucket
      // take effect for in-flight requests.
      if (!buckets.has(opts.bucket)) buckets.set(opts.bucket, new Map());
      const bucket = buckets.get(opts.bucket)!;

      const now = Date.now();
      const entry = bucket.get(tokenId);
      if (!entry || now - entry.windowStart >= WINDOW_MS) {
        bucket.set(tokenId, { count: 1, windowStart: now });
        await next();
        return;
      }

      if (entry.count >= opts.limitPerMinute) {
        return c.json(
          { error: "Rate limit exceeded. Try again in 60 seconds." },
          429,
          { "Retry-After": "60" }
        );
      }

      entry.count += 1;
      await next();
    }
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * For routes that spend the site owner's money or quota (language models,
 * Plaid, Unsplash). Counts every caller, browser sessions included, per
 * account: all of an account's tokens and tabs share one budget, by the minute
 * and by the day. Mount it after requireAuth. Counts live in memory, so a
 * restart clears them. It also names the account as the payer for every paid
 * call the handler makes, which is what paid-budget.ts counts.
 */
export function createPaidRateLimit(opts: Options & { limitPerDay: number }) {
  return createMiddleware(async (c, next) => {
    const userId = (c as unknown as { get(key: string): unknown }).get("userId") as string | null | undefined;
    // requireAuth runs first, so this is a route wired up wrongly. Refuse it:
    // letting it through would be an uncounted way to spend.
    if (!userId) return c.json({ error: "Authentication required" }, 401);

    const now = Date.now();
    const windows = [
      { name: `paid:${opts.bucket}:minute`, ms: WINDOW_MS, limit: opts.limitPerMinute },
      { name: `paid:${opts.bucket}:day`, ms: DAY_MS, limit: opts.limitPerDay },
    ].map((w) => {
      if (!buckets.has(w.name)) buckets.set(w.name, new Map());
      const bucket = buckets.get(w.name)!;
      let entry = bucket.get(userId);
      if (!entry || now - entry.windowStart >= w.ms) {
        entry = { count: 0, windowStart: now };
        bucket.set(userId, entry);
      }
      return { ...w, entry };
    });

    // A refused call spends nothing, so it is not counted.
    const full = windows.filter((w) => w.entry.count >= w.limit).pop();
    if (full) {
      const seconds = Math.max(1, Math.ceil((full.entry.windowStart + full.ms - now) / 1000));
      return c.json(
        {
          error:
            full.ms === DAY_MS
              ? "You have reached today's limit for this. Try again tomorrow."
              : "Rate limit exceeded. Try again in 60 seconds.",
        },
        429,
        { "Retry-After": String(seconds) },
      );
    }
    for (const w of windows) w.entry.count += 1;
    await withPayer(userId, next);
  });
}

/** Test-only helper to clear all rate-limit state between tests. Empties each inner
 * bucket in place so any factory closure still pointing at one sees the cleared map. */
export function __resetRateLimitBuckets() {
  for (const inner of buckets.values()) inner.clear();
  buckets.clear();
}
