// What everyone except the site's owner may cost the owner in a day, together.
//
// rate-limit.ts counts requests per account, so ten Google accounts are ten
// budgets, and one exam request can be forty model calls. This counts the calls
// themselves, at the last moment before each one leaves the server, in one row
// per service per day that every account but the owner's shares. It lives in
// the database: a deploy must not hand out a fresh day.
//
// The owner is never counted or refused here, so nobody can use up their day.
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { db } from "@/db/client";

/**
 * The shared day. Worst case at list prices, about $0.80:
 *   gemini   8 calls, 80k tokens, nearly all output at $7.50 per million: $0.53
 *   groq   100 calls, 100k tokens, at most $0.75 per million:            $0.08
 *   plaid    2 balance checks at about $0.10:                            $0.20
 *   unsplash free, but the key allows 50 searches an hour, so strangers may
 *            not take them all.
 * Claude is not here because strangers never reach it (see llm.ts).
 * groq's tokens are also half of one model's free day, so the owner keeps the
 * rest. Raising a number raises the worst day: redo the sum.
 */
export const STRANGERS_DAY = {
  gemini: { calls: 8, tokens: 80_000 },
  groq: { calls: 100, tokens: 100_000 },
  unsplash: { calls: 20, tokens: 0 },
  plaid: { calls: 2, tokens: 0 },
} as const;
export type PaidService = keyof typeof STRANGERS_DAY;

export class PaidBudgetError extends HTTPException {
  constructor() {
    super(429, { message: "Visitors have used up today's shared allowance for this. Try again tomorrow." });
    this.name = "PaidBudgetError";
  }
}

interface Payer {
  userId: string;
  owner?: Promise<boolean>;
}
const payers = new AsyncLocalStorage<Payer>();

/** Everything `fn` starts, background work included, is paid for by this account. */
export function withPayer<T>(userId: string, fn: () => T): T {
  return payers.run({ userId }, fn);
}

/** For work only the owner can start that has no account on it: admin-token routes. */
export function withOwnerPaying<T>(fn: () => T): T {
  return payers.run({ userId: "", owner: Promise.resolve(true) }, fn);
}

/**
 * True when the call about to be made is the owner's own. Work with no known
 * account behind it counts as a stranger's: a route wired up without a payer
 * then spends the small budget, not the owner's.
 */
export async function ownerPays(): Promise<boolean> {
  const payer = payers.getStore();
  if (!payer) return false;
  payer.owner ??= import("@/modules/courses/repo").then((repo) => repo.isSiteOwner(payer.userId));
  return payer.owner;
}

/**
 * What a model call can use at most: its whole answer allowance, plus its
 * input at two bytes a token (English is nearer four).
 */
export function tokenCeiling(input: string, maxOutput: number): number {
  return Math.ceil(Buffer.byteLength(input) / 2) + maxOutput;
}

/**
 * Call right before every request to a paid service. Throws PaidBudgetError
 * when the strangers' day cannot cover it. The check and the count are one
 * statement, so forty calls at once cannot slip past together. A call that then
 * fails stays counted.
 */
export async function chargePaidCall(service: PaidService, tokens = 0): Promise<void> {
  if (await ownerPays()) return;
  const cap = STRANGERS_DAY[service];
  if (tokens > cap.tokens) throw new PaidBudgetError();
  const day = new Date().toISOString().slice(0, 10);
  const counted = await db.execute(sql`
    INSERT INTO paid_usage AS u (day, service, calls, tokens)
    VALUES (${day}, ${service}, 1, ${tokens})
    ON CONFLICT (day, service) DO UPDATE
      SET calls = u.calls + 1, tokens = u.tokens + EXCLUDED.tokens
      WHERE u.calls < ${cap.calls} AND u.tokens + EXCLUDED.tokens <= ${cap.tokens}
    RETURNING u.calls`);
  if (counted.rows.length === 0) throw new PaidBudgetError();
}
