// What everyone but the owner may cost in a day, together. The SQL's own
// behaviour was checked against a real Postgres when it was written; here the
// database answers "counted" or "refused".
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { execute, isSiteOwner } = vi.hoisted(() => ({ execute: vi.fn(), isSiteOwner: vi.fn() }));
vi.mock("@/db/client", () => ({ db: { execute } }));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner }));

import {
  chargePaidCall,
  ownerPays,
  PaidBudgetError,
  STRANGERS_DAY,
  tokenCeiling,
  withOwnerPaying,
  withPayer,
} from "@/modules/shared/paid-budget";

beforeEach(() => {
  execute.mockReset().mockResolvedValue({ rows: [{ calls: 1 }] });
  isSiteOwner.mockReset().mockImplementation(async (id: string) => id === "owner");
});

describe("the strangers' shared day", () => {
  it("counts a stranger's call and refuses it when the day is full", async () => {
    await withPayer("ava", () => chargePaidCall("unsplash"));
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockResolvedValue({ rows: [] });
    const refused = withPayer("ben", () => chargePaidCall("unsplash"));
    await expect(refused).rejects.toBeInstanceOf(PaidBudgetError);
    await expect(refused).rejects.toMatchObject({ status: 429 });
  });

  it("never counts or refuses the owner", async () => {
    execute.mockResolvedValue({ rows: [] });
    await withPayer("owner", () => chargePaidCall("gemini", 1e9));
    await withOwnerPaying(() => chargePaidCall("plaid"));
    expect(execute).not.toHaveBeenCalled();
  });

  it("treats a call with nobody behind it as a stranger's", async () => {
    expect(await ownerPays()).toBe(false);
    await chargePaidCall("groq", 10);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("keeps the payer for work that outlives the request", async () => {
    let later!: Promise<boolean>;
    await withPayer("owner", async () => {
      later = new Promise((done) => setTimeout(() => done(ownerPays()), 5));
    });
    expect(await later).toBe(true);
  });

  it("refuses when the count cannot be written", async () => {
    execute.mockRejectedValue(new Error("db down"));
    await expect(withPayer("ava", () => chargePaidCall("groq", 1))).rejects.toThrow("db down");
  });

  it("refuses one call bigger than the whole day without asking the database", async () => {
    await expect(chargePaidCall("gemini", STRANGERS_DAY.gemini.tokens + 1)).rejects.toBeInstanceOf(PaidBudgetError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("measures input in bytes, so non-English text is not undercounted", () => {
    expect(tokenCeiling("abcd", 10)).toBe(12);
    expect(tokenCeiling("漢字", 10)).toBe(13);
  });

  it("costs the owner under a dollar on the worst day", () => {
    const { gemini, groq, plaid } = STRANGERS_DAY;
    // Gemini: every call answers in full (4096 + 4096 thinking); what is left
    // is input, at most twice its estimate.
    const out = Math.min(gemini.tokens, gemini.calls * 8192);
    const worst =
      (out * 7.5 + (gemini.tokens - out) * 2 * 1.5) / 1e6 + (groq.tokens * 0.75) / 1e6 + plaid.calls * 0.1;
    expect(worst).toBeLessThan(0.9);
  });
});

it("every file that sends a request to a paid service charges for it", () => {
  const src = join(__dirname, "../../../src");
  const senders = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts"))
    .filter((f) => /api\.groq\.com|api\.unsplash\.com|new PlaidApi/.test(readFileSync(join(src, f), "utf8")));
  expect(senders.sort()).toEqual([
    "modules/rng-capitalist/plaid.ts",
    "modules/shared/llm.ts",
    "modules/trip-groups/unsplash.ts",
  ]);
  for (const f of senders) expect(readFileSync(join(src, f), "utf8")).toMatch(/await (withPayer\(userId, \(\) => )?chargePaidCall\(/);
});
