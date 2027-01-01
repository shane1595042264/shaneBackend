import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockSelectLimit,
  mockSelectFor,
  mockTransaction,
  mockInsertValues,
  mockUpsert,
  mockUpdate,
  mockSet,
  mockGetSettings,
  mockIsSiteOwner,
} = vi.hoisted(() => ({
  mockSelectLimit: vi.fn(),
  mockSelectFor: vi.fn(),
  mockTransaction: vi.fn(),
  mockInsertValues: vi.fn(),
  mockUpsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockSet: vi.fn(),
  mockGetSettings: vi.fn(),
  mockIsSiteOwner: vi.fn(),
}));

vi.mock("@/db/client", () => {
  // The SRS read awaits .limit() directly; the card read inside the
  // transaction chains .for("update") after it (SHAN-556).
  const select = () => ({
    from: () => ({
      where: () => ({
        limit: () => {
          const p = mockSelectLimit();
          return Object.assign(Promise.resolve(p), {
            for: (strength: string) => {
              mockSelectFor(strength);
              return p;
            },
          });
        },
      }),
    }),
  });
  const update = () => ({
    set: (values: unknown) => {
      mockSet(values);
      return { where: () => mockUpdate() };
    },
  });
  return {
    db: {
      transaction: (fn: (tx: unknown) => unknown) => {
        mockTransaction();
        return fn({ select, update });
      },
      select,
      insert: () => ({
        values: () => {
          // vocabReviews insert is awaited directly; vocabSrs insert chains .onConflictDoUpdate.
          const p = Promise.resolve(mockInsertValues()) as Promise<unknown> & {
            onConflictDoUpdate?: () => Promise<unknown>;
          };
          p.onConflictDoUpdate = () => mockUpsert();
          return p;
        },
      }),
      update,
    },
  };
});

vi.mock("@/modules/practice/settings-repo", () => ({
  getSettings: (...a: unknown[]) => mockGetSettings(...a),
}));

vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: mockIsSiteOwner }));

import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { applyReview } from "@/modules/practice/vocab-srs-repo";

const NOW = new Date("2026-07-24T12:00:00Z");
const baseInput = {
  userId: "u1",
  sessionId: "s1",
  itemId: "w1",
  locationId: "loc1",
  locationName: "Home",
  locationNormalized: "home",
  now: NOW,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockIsSiteOwner.mockResolvedValue(true);
  mockGetSettings.mockResolvedValue({
    vocabIntervalL1Days: 1,
    vocabIntervalL2Days: 3,
    vocabLapseIntervalDays: 1,
    vocabLevelToMemorize: 3,
  });
  mockInsertValues.mockResolvedValue(undefined);
  mockUpsert.mockResolvedValue(undefined);
  mockUpdate.mockResolvedValue(undefined);
});

describe("applyReview", () => {
  it("new word + remember → level 1, not memorized, no card write", async () => {
    mockSelectLimit.mockResolvedValueOnce([]); // no existing SRS row
    const res = await applyReview({ ...baseInput, grade: "remember" });
    expect(res.level).toBe(1);
    expect(res.memorized).toBe(false);
    expect(res.longTermMemorized).toBe(false);
    expect(mockUpsert).toHaveBeenCalledTimes(1); // SRS upsert
    expect(mockUpdate).not.toHaveBeenCalled(); // card memorization NOT written
  });

  it("level 2 + remember → memorized, writes memorization location to the card", async () => {
    mockSelectLimit
      .mockResolvedValueOnce([{ level: 2, dueAt: NOW, memorizedAt: null, reps: 4, lapses: 1 }]) // existing SRS
      .mockResolvedValueOnce([{ locations: [] }]); // card memorizationLocations
    const res = await applyReview({ ...baseInput, grade: "remember" });
    expect(res.level).toBe(3);
    expect(res.memorized).toBe(true);
    expect(res.longTermMemorized).toBe(false); // only 1 location so far
    expect(mockUpdate).toHaveBeenCalledTimes(1); // card write happened
    // SHAN-556: the card read-modify-write holds a row lock in a transaction.
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSelectFor).toHaveBeenCalledWith("update");
  });

  // Anyone signed in can practice; the card is public and the owner's.
  it("keeps a stranger's memorized word in their own record and off the card", async () => {
    mockIsSiteOwner.mockResolvedValue(false);
    mockSelectLimit.mockResolvedValueOnce([{ level: 2, dueAt: NOW, memorizedAt: null, reps: 4, lapses: 0 }]);
    const res = await applyReview({ ...baseInput, userId: "stranger", grade: "remember" });
    expect(mockIsSiteOwner).toHaveBeenCalledWith("stranger");
    expect(res).toMatchObject({ level: 3, memorized: true, longTermMemorized: false });
    expect(mockUpsert).toHaveBeenCalledTimes(1);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("level 2 + remember when card already at 6 locations → long-term memorized flips", async () => {
    const six = ["a", "b", "c", "d", "e", "f"];
    mockSelectLimit
      .mockResolvedValueOnce([{ level: 2, dueAt: NOW, memorizedAt: null, reps: 4, lapses: 0 }])
      .mockResolvedValueOnce([{ locations: six }]);
    const res = await applyReview({ ...baseInput, grade: "remember" });
    expect(res.memorized).toBe(true);
    expect(res.longTermMemorized).toBe(true); // 6 + Home = 7
  });

  // SHAN-773: the card may already hold the place (recited there, or added in
  // the knowledge panel), so updatedAt moves only if the stored list differs.
  it("stamps the card's updatedAt with a CASE over the written columns, not a Date", async () => {
    mockSelectLimit
      .mockResolvedValueOnce([{ level: 2, dueAt: NOW, memorizedAt: null, reps: 4, lapses: 0 }])
      .mockResolvedValueOnce([{ locations: ["Home"] }]);
    await applyReview({ ...baseInput, grade: "remember" });
    const values = mockSet.mock.calls[0][0] as Record<string, unknown>;
    expect(values.memorizationLocations).toEqual(["Home"]);
    expect(values.updatedAt).toBeInstanceOf(SQL);
    const { sql: text, params } = new PgDialect().sqlToQuery(values.updatedAt as SQL);
    expect(text).toMatch(/^case when \(.*"memorization_locations" is distinct from \$1::jsonb.*\) then now\(\) else "vocab_words"\."updated_at" end$/);
    expect(params[0]).toBe(JSON.stringify(["Home"]));
  });

  it("forget → not memorized, no card write", async () => {
    mockSelectLimit.mockResolvedValueOnce([{ level: 2, dueAt: NOW, memorizedAt: null, reps: 3, lapses: 0 }]);
    const res = await applyReview({ ...baseInput, grade: "forget" });
    expect(res.level).toBe(1);
    expect(res.memorized).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
