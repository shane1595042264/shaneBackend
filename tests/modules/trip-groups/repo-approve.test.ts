import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelectFor, mockTransaction, mockSet, mockReturning } = vi.hoisted(() => ({
  mockSelectFor: vi.fn(),
  mockTransaction: vi.fn(),
  mockSet: vi.fn(),
  mockReturning: vi.fn(),
}));

vi.mock("@/db/client", () => {
  // approveSuggestion reads the group with .for("update") inside a transaction
  // (SHAN-563); the claim UPDATE returns rows, the itinerary UPDATE does not.
  const select = () => ({ from: () => ({ where: () => ({ for: mockSelectFor }) }) });
  const update = () => ({
    set: (v: unknown) => {
      mockSet(v);
      const where = { returning: mockReturning, then: (r: (v: unknown) => void) => r(undefined) };
      return { where: () => where };
    },
  });
  return {
    db: {
      transaction: (fn: (tx: unknown) => unknown) => {
        mockTransaction();
        return fn({ select, update });
      },
      update,
    },
  };
});

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { approveSuggestion, saveItinerary, saveItineraryMerged } from "@/modules/trip-groups/repo";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("approveSuggestion (SHAN-563)", () => {
  it("merges onto the itinerary read under FOR UPDATE, then claims and writes", async () => {
    mockSelectFor.mockResolvedValue([{ itinerary: { stored: true } }]);
    mockReturning.mockResolvedValue([{ id: "s1" }]);
    const merge = vi.fn(() => ({ merged: true }));

    const result = await approveSuggestion("g1", "s1", "u1", merge);

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSelectFor).toHaveBeenCalledWith("update");
    expect(merge).toHaveBeenCalledWith({ stored: true });
    expect(mockSet).toHaveBeenNthCalledWith(1, expect.objectContaining({ status: "approved", resolvedBy: "u1" }));
    expect(mockSet).toHaveBeenNthCalledWith(2, expect.objectContaining({ itinerary: { merged: true } }));
    expect(result).toMatchObject({ itinerary: { merged: true } });
  });

  it("returns invalid without claiming or writing when the merge fails", async () => {
    mockSelectFor.mockResolvedValue([{ itinerary: { stored: true } }]);
    expect(await approveSuggestion("g1", "s1", "u1", () => null)).toBe("invalid");
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("returns resolved without writing the itinerary when the claim loses", async () => {
    mockSelectFor.mockResolvedValue([{ itinerary: null }]);
    mockReturning.mockResolvedValue([]);
    expect(await approveSuggestion("g1", "s1", "u1", () => ({ merged: true }))).toBe("resolved");
    expect(mockSet).toHaveBeenCalledTimes(1);
  });
});

describe("saveItineraryMerged (SHAN-565)", () => {
  it("merges onto the itinerary read under FOR UPDATE, then writes", async () => {
    mockSelectFor.mockResolvedValue([{ itinerary: { stored: true } }]);
    const merge = vi.fn(() => ({ merged: true }));

    const result = await saveItineraryMerged("g1", merge);

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSelectFor).toHaveBeenCalledWith("update");
    expect(merge).toHaveBeenCalledWith({ stored: true });
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ itinerary: { merged: true } }));
    expect(result).toMatchObject({ itinerary: { merged: true } });
  });

  it("returns invalid without writing when the merge fails", async () => {
    mockSelectFor.mockResolvedValue([{ itinerary: { stored: true } }]);
    expect(await saveItineraryMerged("g1", () => null)).toBe("invalid");
    expect(mockSet).not.toHaveBeenCalled();
  });
});

describe("saveItinerary (SHAN-776)", () => {
  it("decides both stamps in the UPDATE by jsonb distinctness", async () => {
    mockReturning.mockImplementation(async () => [{ itineraryGeneratedAt: new Date() }]);
    await saveItinerary("g1", { summary: "Trip.", days: [] });
    const set = mockSet.mock.calls[0][0] as Record<string, unknown>;
    expect(set.itinerary).toEqual({ summary: "Trip.", days: [] });
    for (const col of ["itineraryGeneratedAt", "updatedAt"]) {
      const { sql: text, params } = new PgDialect().sqlToQuery(set[col] as SQL);
      expect(text).toMatch(/case when "trip_groups"\."itinerary" is distinct from \$1::jsonb then \$2::timestamptz else/);
      expect(params[0]).toBe(JSON.stringify({ summary: "Trip.", days: [] }));
    }
  });

  it("reports unchanged when the row kept its old stamp", async () => {
    const old = new Date("2026-09-01T08:00:00Z");
    mockReturning.mockResolvedValue([{ itineraryGeneratedAt: old }]);
    expect(await saveItinerary("g1", { summary: "Trip.", days: [] })).toEqual({
      itineraryGeneratedAt: old,
      unchanged: true,
    });
  });

  it("reports changed when the row took the new stamp", async () => {
    // RETURNING hands back the value the SET wrote, which is the call's `now`.
    let written: Date | undefined;
    mockSet.mockImplementation((v: Record<string, SQL>) => {
      written = new PgDialect().sqlToQuery(v.itineraryGeneratedAt).params[1] as Date;
    });
    mockReturning.mockImplementation(async () => [{ itineraryGeneratedAt: new Date(written!.getTime()) }]);
    const result = await saveItinerary("g1", { summary: "Trip.", days: [] });
    expect(result.unchanged).toBe(false);
  });
});
