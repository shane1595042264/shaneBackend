import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelect, mockUpdate, mockStamp } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockUpdate: vi.fn(),
  mockStamp: vi.fn((_changes: unknown, col: unknown, stamp?: unknown) => ({ stamp: col, with: stamp })),
}));

vi.mock("@/db/client", () => ({
  db: { select: mockSelect, update: mockUpdate },
}));
vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));
vi.mock("@/db/schema", () => ({
  practiceSettings: {
    id: {},
    setsPerStrike: { col: "setsPerStrike" },
    strikesPerLoadedLocation: { col: "strikesPerLoadedLocation" },
    locationsToSolidify: { col: "locationsToSolidify" },
    vocabIntervalL1Days: { col: "vocabIntervalL1Days" },
    vocabIntervalL2Days: { col: "vocabIntervalL2Days" },
    vocabLapseIntervalDays: { col: "vocabLapseIntervalDays" },
    vocabLevelToMemorize: { col: "vocabLevelToMemorize" },
    updatedAt: { col: "updatedAt" },
    updatedBy: { col: "updatedBy" },
  },
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ c, v })),
  sql: vi.fn((strings: TemplateStringsArray, ...params: unknown[]) => ({
    fragments: [...strings],
    params,
  })),
}));

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "limit", "set", "returning"]) {
    c[m] = vi.fn(() => c);
  }
  Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
  return c;
}

import { updateSettings } from "@/modules/practice/settings-repo";

const row = {
  setsPerStrike: 5,
  strikesPerLoadedLocation: 5,
  locationsToSolidify: 7,
  vocabIntervalL1Days: 1,
  vocabIntervalL2Days: 3,
  vocabLapseIntervalDays: 1,
  vocabLevelToMemorize: 3,
  updatedAt: new Date("2026-11-01T00:00:00Z"),
  updatedBy: "u0",
};

beforeEach(() => vi.clearAllMocks());

// SHAN-762: /settings/practice saves every field, so a Save that changes
// nothing must keep "Last updated ... by ...".
describe("updateSettings", () => {
  it("stamps updatedAt and updatedBy through stampIfAnyChanged over the patched columns", async () => {
    const c = chain([row]);
    mockUpdate.mockReturnValue(c);

    await updateSettings("u1", { setsPerStrike: 5, vocabLevelToMemorize: 3 });

    const changes = [
      [{ col: "setsPerStrike" }, 5],
      [{ col: "vocabLevelToMemorize" }, 3],
    ];
    expect(mockStamp).toHaveBeenCalledWith(changes, { col: "updatedAt" });
    expect(mockStamp).toHaveBeenCalledWith(changes, { col: "updatedBy" }, {
      fragments: ["", "::uuid"],
      params: ["u1"],
    });

    const arg = (c.set as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(Object.keys(arg).sort()).toEqual([
      "setsPerStrike",
      "updatedAt",
      "updatedBy",
      "vocabLevelToMemorize",
    ]);
    expect(arg).toMatchObject({
      setsPerStrike: 5,
      vocabLevelToMemorize: 3,
      updatedAt: { stamp: { col: "updatedAt" } },
      updatedBy: { stamp: { col: "updatedBy" } },
    });
  });

  it("does not write when the patch carries no fields", async () => {
    mockSelect.mockReturnValue(chain([row]));

    const out = await updateSettings("u1", {});

    expect(mockUpdate).not.toHaveBeenCalled();
    expect(out).toEqual(row);
  });
});
