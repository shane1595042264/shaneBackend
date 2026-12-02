import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelect, mockInsert, mockUpdate, mockTransaction } = vi.hoisted(() => ({
  mockTransaction: vi.fn(),
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, transaction: mockTransaction },
}));
vi.mock("@/db/schema", () => ({
  trips: { id: {}, slug: {}, title: {}, ownerId: {}, html: {}, sourceFilename: {}, createdAt: {}, updatedAt: {} },
  users: { id: {}, name: {} },
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ c, v })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
  asc: vi.fn((c: unknown) => ({ c, dir: "asc" })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  lt: vi.fn((c: unknown, v: unknown) => ({ c, v, op: "lt" })),
  sql: vi.fn((strings: TemplateStringsArray, ...params: unknown[]) => ({
    fragments: [...strings],
    params,
  })),
}));
// Deterministic slug so createTrip's collision probe doesn't touch the db.
vi.mock("@/modules/trips/slug", () => ({
  generateUniqueSlug: vi.fn(async () => "tokyo-2026"),
}));

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "orderBy", "limit", "leftJoin", "values", "set", "returning"]) {
    c[m] = vi.fn(() => c);
  }
  Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
  return c;
}

import { or } from "drizzle-orm";
import { generateUniqueSlug } from "@/modules/trips/slug";
import {
  createTrip,
  findDuplicateTrip,
  normalizeTitle,
  updateTripBySlug,
  withTripCreateLock,
} from "@/modules/trips/repo";

beforeEach(() => vi.clearAllMocks());

const baseRow = {
  id: "trip-1",
  slug: "tokyo-2026",
  title: "Tokyo 2026",
  html: "<h1>Tokyo</h1>",
  sourceFilename: null,
  createdAt: new Date("2026-07-23T00:00:00Z"),
  updatedAt: new Date("2026-07-23T00:00:00Z"),
};

describe("createTrip", () => {
  it("populates ownerName from the users table for an owner-attributed trip", async () => {
    mockInsert.mockReturnValue(chain([{ ...baseRow, ownerId: "user-1" }]));
    mockSelect.mockReturnValue(chain([{ name: "Shane" }]));

    const trip = await createTrip({ ownerId: "user-1", title: "Tokyo 2026", html: "<h1>Tokyo</h1>", sourceFilename: null });

    expect(trip.ownerName).toBe("Shane");
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });

  it("returns null ownerName for an anonymous trip without querying users", async () => {
    mockInsert.mockReturnValue(chain([{ ...baseRow, ownerId: null }]));

    const trip = await createTrip({ ownerId: null, title: "Tokyo 2026", html: "<h1>Tokyo</h1>", sourceFilename: null });

    expect(trip.ownerName).toBeNull();
    expect(mockSelect).not.toHaveBeenCalled();
  });
});

describe("withTripCreateLock (SHAN-750)", () => {
  function fakeTx() {
    return { execute: vi.fn(async () => undefined), select: vi.fn(), insert: vi.fn() };
  }

  it("takes the advisory lock before running the callback, inside one transaction", async () => {
    const tx = fakeTx();
    const order: string[] = [];
    tx.execute.mockImplementation(async () => {
      order.push("lock");
    });
    mockTransaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));

    const out = await withTripCreateLock(async (t) => {
      order.push("body");
      expect(t).toBe(tx);
      return "done";
    });

    expect(out).toBe("done");
    expect(order).toEqual(["lock", "body"]);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    const lockSql = (tx.execute.mock.calls[0] as unknown[])[0] as { fragments: string[]; params: unknown[] };
    expect(lockSql.fragments.join("?")).toContain("pg_advisory_xact_lock(hashtextextended(");
    // One global key: the slug namespace every upload competes for is global.
    expect(lockSql.params).toEqual(["trips:create"]);
  });

  it("createTrip and findDuplicateTrip run on the executor they are given", async () => {
    const tx = fakeTx();
    tx.select
      .mockReturnValueOnce(chain([])) // duplicate check
      .mockReturnValueOnce(chain([])) // slug probe
      .mockReturnValueOnce(chain([{ name: "Shane" }])); // owner name
    tx.insert.mockReturnValue(chain([{ ...baseRow, ownerId: "user-1" }]));
    (generateUniqueSlug as any).mockImplementationOnce(
      async (_title: string, taken: (s: string) => Promise<boolean>) => {
        expect(await taken("tokyo-2026")).toBe(false);
        return "tokyo-2026";
      },
    );

    expect(await findDuplicateTrip({ title: "Tokyo 2026", html: "<h1>Tokyo</h1>" }, tx as any)).toBeNull();
    const trip = await createTrip(
      { ownerId: "user-1", title: "Tokyo 2026", html: "<h1>Tokyo</h1>", sourceFilename: null },
      tx as any,
    );

    expect(trip.ownerName).toBe("Shane");
    expect(tx.select).toHaveBeenCalledTimes(3);
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });
});

describe("updateTripBySlug", () => {
  it("populates ownerName from the users table after an owner-attributed update", async () => {
    mockUpdate.mockReturnValue(chain([{ ...baseRow, ownerId: "user-1" }]));
    mockSelect.mockReturnValue(chain([{ name: "Shane" }]));

    const trip = await updateTripBySlug("tokyo-2026", { title: "Tokyo 2026 v2" });

    expect(trip?.ownerName).toBe("Shane");
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });

  it("returns null ownerName for an anonymous trip update without querying users", async () => {
    mockUpdate.mockReturnValue(chain([{ ...baseRow, ownerId: null }]));

    const trip = await updateTripBySlug("tokyo-2026", { title: "Tokyo 2026 v2" });

    expect(trip?.ownerName).toBeNull();
    expect(mockSelect).not.toHaveBeenCalled();
  });

  // SHAN-757: updatedAt drives the "edited" badge, so re-sending the stored
  // itinerary must keep it. The stamp is a CASE decided inside the UPDATE.
  it("stamps updatedAt only when a patched field differs from the stored one", async () => {
    const c = chain([{ ...baseRow, ownerId: null }]);
    mockUpdate.mockReturnValue(c);

    await updateTripBySlug("tokyo-2026", {
      html: "<h1>Tokyo</h1>",
      title: "Tokyo 2026",
      sourceFilename: null,
    });

    const arg = (c.set as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(arg.updatedAt).not.toBeInstanceOf(Date);
    expect(arg.updatedAt.fragments.join("?")).toBe("case when ? then now() else ? end");
    const [changed] = arg.updatedAt.params;
    expect(changed.or.map((p: { params: unknown[] }) => p.params[1])).toEqual([
      "<h1>Tokyo</h1>",
      "Tokyo 2026",
      null,
    ]);
    expect(changed.or[0].fragments.join("?")).toBe("? is distinct from ?");
    expect(arg).toMatchObject({ html: "<h1>Tokyo</h1>", title: "Tokyo 2026", sourceFilename: null });
  });

  it("compares only the fields the patch carries", async () => {
    const c = chain([{ ...baseRow, ownerId: null }]);
    mockUpdate.mockReturnValue(c);

    await updateTripBySlug("tokyo-2026", { title: "Tokyo 2026 v2" });

    const arg = (c.set as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(arg.updatedAt.params[0].or).toHaveLength(1);
    expect(arg).not.toHaveProperty("html");
    expect(arg).not.toHaveProperty("sourceFilename");
  });

  it("returns null when the slug does not exist", async () => {
    mockUpdate.mockReturnValue(chain([]));

    const trip = await updateTripBySlug("missing", { title: "x" });

    expect(trip).toBeNull();
    expect(mockSelect).not.toHaveBeenCalled();
  });
});

describe("normalizeTitle (SHAN-514)", () => {
  it("trims, collapses internal whitespace and lowercases", () => {
    expect(normalizeTitle("  Europe   Trip\nItinerary ")).toBe("europe trip itinerary");
  });

  it("treats two spellings of the same title as equal", () => {
    expect(normalizeTitle("Tokyo Trip")).toBe(normalizeTitle("tokyo  trip"));
  });

  it("leaves a title that is already normal alone", () => {
    expect(normalizeTitle("tokyo trip")).toBe("tokyo trip");
  });
});

describe("findDuplicateTrip (SHAN-514)", () => {
  const match = {
    slug: "europe-trip",
    title: "Europe Trip",
    createdAt: new Date("2026-05-24T05:15:31.501Z"),
  };

  it("returns the matching trip", async () => {
    mockSelect.mockReturnValue(chain([match]));

    const found = await findDuplicateTrip({ title: "Europe Trip", html: "<h1>Europe</h1>" });

    expect(found).toEqual(match);
  });

  it("returns null when nothing matches", async () => {
    mockSelect.mockReturnValue(chain([]));

    const found = await findDuplicateTrip({ title: "Brand New", html: "<h1>New</h1>" });

    expect(found).toBeNull();
  });

  it("matches on both the title and the html hash when a title is present", async () => {
    mockSelect.mockReturnValue(chain([]));

    await findDuplicateTrip({ title: "Europe Trip", html: "<h1>Europe</h1>" });

    expect((or as any).mock.calls[0]).toHaveLength(2);
  });

  it("matches on the html hash alone when the title is null", async () => {
    mockSelect.mockReturnValue(chain([]));

    await findDuplicateTrip({ title: null, html: "<h1>Europe</h1>" });

    // An untitled upload is not an identity — only identical bytes count.
    expect((or as any).mock.calls[0]).toHaveLength(1);
  });

  it("does not build a title arm for a whitespace-only title", async () => {
    mockSelect.mockReturnValue(chain([]));

    await findDuplicateTrip({ title: "   ", html: "<h1>Europe</h1>" });

    expect((or as any).mock.calls[0]).toHaveLength(1);
  });
});
