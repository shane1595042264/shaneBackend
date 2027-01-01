import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const { mockCreate, mockList, mockGet, mockUpdate, mockDelete, mockFindDuplicate, mockWithLock, TX } = vi.hoisted(() => ({
  TX: { tx: true },
  mockWithLock: vi.fn(),
  mockCreate: vi.fn(),
  mockList: vi.fn(),
  mockGet: vi.fn(),
  mockUpdate: vi.fn(),
  mockDelete: vi.fn(),
  mockFindDuplicate: vi.fn(),
}));

// The owner gate has its own suite: tests/modules/auth/site-owner.test.ts.
vi.mock("@/modules/auth/site-owner", () => ({
  requireSiteOwner: async (_c: any, next: any) => { await next(); },
}));

vi.mock("@/modules/trips/repo", () => ({
  createTrip: mockCreate,
  listTrips: mockList,
  getTripBySlug: mockGet,
  updateTripBySlug: mockUpdate,
  deleteTripBySlug: mockDelete,
  findDuplicateTrip: mockFindDuplicate,
  withTripCreateLock: mockWithLock,
}));

vi.mock("@/modules/auth/middleware", () => ({
  // X-Test-Scopes simulates a PAT (comma-separated scopes); without it the
  // caller is a browser JWT (scopes null) or anonymous.
  optionalAuth: async (c: any, next: any) => {
    c.set("userId", c.req.header("X-Test-User") ?? null);
    const scopes = c.req.header("X-Test-Scopes");
    c.set("tokenScopes", scopes === undefined ? null : scopes.split(",").filter(Boolean));
    await next();
  },
  requireAuth: async (c: any, next: any) => {
    const u = c.req.header("X-Test-User");
    if (!u) return c.json({ error: "auth" }, 401);
    c.set("userId", u);
    c.set("tokenScopes", null);
    await next();
  },
  requireScope: (scope: string) => async (c: any, next: any) => {
    const scopes = c.get("tokenScopes");
    if (scopes !== null && !scopes.includes(scope)) {
      return c.json({ error: `Token missing required scope: ${scope}` }, 403);
    }
    await next();
  },
}));

import { tripsRoutes } from "@/modules/trips/routes";

beforeEach(() => {
  vi.clearAllMocks();
  // Default: nothing is a duplicate, so every pre-SHAN-514 test still
  // describes a plain create. The duplicate cases opt in explicitly.
  mockFindDuplicate.mockResolvedValue(null);
  mockWithLock.mockImplementation((fn: (tx: unknown) => unknown) => fn(TX));
});

const app = new Hono().route("/api/trips", tripsRoutes);

describe("POST /api/trips (JSON)", () => {
  it("accepts anonymous uploads (no auth) — owner stored as null", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "anon", title: "Anon", sourceFilename: null, createdAt: new Date(),
    });
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: "<title>Anon</title><body></body>" }),
    });
    expect(res.status).toBe(201);
    expect(mockCreate).toHaveBeenCalledWith({
      ownerId: null,
      title: "Anon",
      html: "<title>Anon</title><body></body>",
      sourceFilename: null,
    }, TX);
  });

  it("attributes to user when authed", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "tokyo-trip", title: "Tokyo Trip",
      sourceFilename: null, createdAt: new Date("2026-01-01"),
    });
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>Tokyo Trip</title><body></body>" }),
    });
    expect(res.status).toBe(201);
    expect(mockCreate).toHaveBeenCalledWith({
      ownerId: "u1",
      title: "Tokyo Trip",
      html: "<title>Tokyo Trip</title><body></body>",
      sourceFilename: null,
    }, TX);
  });

  it("prefers explicit body title over extracted <title>", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "manual", title: "Manual Override",
      sourceFilename: null, createdAt: new Date(),
    });
    await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>From HTML</title>", title: "Manual Override" }),
    });
    expect(mockCreate.mock.calls[0][0].title).toBe("Manual Override");
  });

  it("falls back to null title when no <title>, no <h1>, no override", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "abcdefgh", title: null,
      sourceFilename: null, createdAt: new Date(),
    });
    await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<p>just a paragraph</p>" }),
    });
    expect(mockCreate.mock.calls[0][0].title).toBeNull();
  });

  // SHAN-698: "   " used to win the precedence order and be stored as the title.
  it("a whitespace-only body title falls back to the <title> tag", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "from-html", title: "From HTML", sourceFilename: null, createdAt: new Date(),
    });
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>From HTML</title>", title: "   " }),
    });
    expect(res.status).toBe(201);
    expect(mockCreate.mock.calls[0][0].title).toBe("From HTML");
    expect(mockFindDuplicate.mock.calls[0][0].title).toBe("From HTML");
  });

  it("trims padding off an explicit body title", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "manual", title: "Manual", sourceFilename: null, createdAt: new Date(),
    });
    await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>From HTML</title>", title: "  Manual  " }),
    });
    expect(mockCreate.mock.calls[0][0].title).toBe("Manual");
  });

  it("a filename that cleans down to nothing gives a null title, not an empty one", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "abcdefgh", title: null, sourceFilename: "__.html", createdAt: new Date(),
    });
    await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<p>no title</p>", filename: "__.html" }),
    });
    expect(mockCreate.mock.calls[0][0].title).toBeNull();
  });

  it("caps a filename-derived title at 200 chars", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "x", title: "a".repeat(200), sourceFilename: null, createdAt: new Date(),
    });
    await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<p>no title</p>", filename: `${"a".repeat(240)}.html` }),
    });
    expect(mockCreate.mock.calls[0][0].title).toBe("a".repeat(200));
  });

  it("rejects empty html", async () => {
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "" }),
    });
    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("POST /api/trips (multipart)", () => {
  it("accepts a multipart file upload and extracts title", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "tokyo-trip", title: "Tokyo Trip",
      sourceFilename: "itinerary.html", createdAt: new Date(),
    });
    const form = new FormData();
    form.append("file", new File(["<title>Tokyo Trip</title>"], "itinerary.html", { type: "text/html" }));
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "X-Test-User": "u1" },
      body: form,
    });
    expect(res.status).toBe(201);
    expect(mockCreate.mock.calls[0][0]).toMatchObject({
      ownerId: "u1",
      title: "Tokyo Trip",
      sourceFilename: "itinerary.html",
    });
  });

  it("falls back to a cleaned-up filename when html has no title at all", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "x", title: "my italy trip",
      sourceFilename: "my_italy_trip.html", createdAt: new Date(),
    });
    const form = new FormData();
    form.append("file", new File(["<p>no title here</p>"], "my_italy_trip.html"));
    await app.request("/api/trips", { method: "POST", headers: { "X-Test-User": "u1" }, body: form });
    expect(mockCreate.mock.calls[0][0].title).toBe("my italy trip");
  });

  it("returns 400 when 'file' is missing", async () => {
    const form = new FormData();
    form.append("notfile", "oops");
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "X-Test-User": "u1" },
      body: form,
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/trips duplicate detection (SHAN-514)", () => {
  const existing = {
    slug: "tokyo-trip",
    title: "Tokyo Trip",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };

  it("refuses a duplicate with 409 and points at the existing trip", async () => {
    mockFindDuplicate.mockResolvedValue(existing);
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>Tokyo Trip</title>" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("duplicate_trip");
    expect(body.existing.slug).toBe("tokyo-trip");
    // The whole point: no second public URL gets minted.
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("checks the resolved title, not the raw body title", async () => {
    mockFindDuplicate.mockResolvedValue(null);
    mockCreate.mockResolvedValue({
      id: "t1", slug: "from-html", title: "From HTML", sourceFilename: null, createdAt: new Date(),
    });
    await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>From HTML</title>" }),
    });
    expect(mockFindDuplicate).toHaveBeenCalledWith({
      title: "From HTML",
      html: "<title>From HTML</title>",
    }, TX);
  });

  it("force:true in a JSON body creates the copy anyway", async () => {
    mockFindDuplicate.mockResolvedValue(existing);
    mockCreate.mockResolvedValue({
      id: "t2", slug: "tokyo-trip-ab12", title: "Tokyo Trip", sourceFilename: null, createdAt: new Date(),
    });
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>Tokyo Trip</title>", force: true }),
    });
    expect(res.status).toBe(201);
    expect(mockCreate).toHaveBeenCalled();
    // force short-circuits the lookup entirely rather than ignoring its result.
    expect(mockFindDuplicate).not.toHaveBeenCalled();
  });

  it("force as a multipart field creates the copy anyway", async () => {
    mockFindDuplicate.mockResolvedValue(existing);
    mockCreate.mockResolvedValue({
      id: "t2", slug: "tokyo-trip-ab12", title: "Tokyo Trip",
      sourceFilename: "itinerary.html", createdAt: new Date(),
    });
    const form = new FormData();
    form.append("file", new File(["<title>Tokyo Trip</title>"], "itinerary.html", { type: "text/html" }));
    form.append("force", "true");
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "X-Test-User": "u1" },
      body: form,
    });
    expect(res.status).toBe(201);
    expect(mockCreate).toHaveBeenCalled();
  });

  it("a multipart upload without force is still checked", async () => {
    mockFindDuplicate.mockResolvedValue(existing);
    const form = new FormData();
    form.append("file", new File(["<title>Tokyo Trip</title>"], "itinerary.html", { type: "text/html" }));
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "X-Test-User": "u1" },
      body: form,
    });
    expect(res.status).toBe(409);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("runs the duplicate check and the insert inside one create lock (SHAN-750)", async () => {
    const order: string[] = [];
    mockWithLock.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      order.push("lock");
      const out = await fn(TX);
      order.push("unlock");
      return out;
    });
    mockFindDuplicate.mockImplementation(async () => {
      order.push("check");
      return null;
    });
    mockCreate.mockImplementation(async () => {
      order.push("insert");
      return { id: "t1", slug: "tokyo-trip", title: "Tokyo Trip", sourceFilename: null, createdAt: new Date() };
    });
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>Tokyo Trip</title>" }),
    });
    expect(res.status).toBe(201);
    expect(order).toEqual(["lock", "check", "insert", "unlock"]);
    expect(mockFindDuplicate.mock.calls[0][1]).toBe(TX);
    expect(mockCreate.mock.calls[0][1]).toBe(TX);
  });

  it("a duplicate found under the lock is a 409, not an insert (SHAN-750)", async () => {
    mockFindDuplicate.mockResolvedValue(existing);
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>Tokyo Trip</title>" }),
    });
    expect(res.status).toBe(409);
    expect(mockWithLock).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("ignores a force field that is not an affirmative string", async () => {
    mockFindDuplicate.mockResolvedValue(existing);
    const form = new FormData();
    form.append("file", new File(["<title>Tokyo Trip</title>"], "itinerary.html", { type: "text/html" }));
    form.append("force", "false");
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "X-Test-User": "u1" },
      body: form,
    });
    expect(res.status).toBe(409);
  });
});

describe("GET /api/trips", () => {
  it("lists trips (anonymous OK); no params → full list, nextCursor null", async () => {
    mockList.mockResolvedValue([{ id: "t1", slug: "tokyo", title: "Tokyo" }]);
    const res = await app.request("/api/trips");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.trips).toHaveLength(1);
    expect(body.nextCursor).toBeNull();
    // Legacy behavior preserved: called with no bounds.
    expect(mockList).toHaveBeenCalledWith({ limit: undefined, cursor: undefined });
  });

  it("passes limit + cursor through to the repo", async () => {
    mockList.mockResolvedValue([]);
    await app.request("/api/trips?limit=10&cursor=2026-01-01T00:00:00.000Z");
    expect(mockList).toHaveBeenCalledWith({ limit: 10, cursor: "2026-01-01T00:00:00.000Z" });
  });

  it("rejects a malformed (non-ISO) cursor with 400 instead of silently returning page 1", async () => {
    mockList.mockResolvedValue([]);
    const res = await app.request("/api/trips?cursor=not-a-date");
    expect(res.status).toBe(400);
    expect(mockList).not.toHaveBeenCalled();
  });

  it("returns nextCursor = last createdAt plus row id when a full page comes back", async () => {
    const last = new Date("2026-02-01T12:00:00.000Z");
    mockList.mockResolvedValue([
      { id: "t1", slug: "a", title: "A", createdAt: new Date("2026-03-01T00:00:00.000Z") },
      { id: "t2", slug: "b", title: "B", createdAt: last },
    ]);
    const res = await app.request("/api/trips?limit=2");
    const body = await res.json();
    expect(body.nextCursor).toBe(`${last.toISOString()}_t2`);
  });

  it("returns nextCursor null when fewer than limit rows come back (last page)", async () => {
    mockList.mockResolvedValue([
      { id: "t1", slug: "a", title: "A", createdAt: new Date("2026-03-01T00:00:00.000Z") },
    ]);
    const res = await app.request("/api/trips?limit=10");
    const body = await res.json();
    expect(body.nextCursor).toBeNull();
  });

  it("rejects an out-of-range limit at the validator (0)", async () => {
    const res = await app.request("/api/trips?limit=0");
    expect(res.status).toBe(400);
    expect(mockList).not.toHaveBeenCalled();
  });

  it("rejects a non-numeric limit at the validator", async () => {
    const res = await app.request("/api/trips?limit=abc");
    expect(res.status).toBe(400);
    expect(mockList).not.toHaveBeenCalled();
  });
});

describe("GET /api/trips/:slug", () => {
  it("returns the trip when found", async () => {
    mockGet.mockResolvedValue({ slug: "tokyo", title: "Tokyo", html: "<p>hi</p>" });
    const res = await app.request("/api/trips/tokyo");
    expect(res.status).toBe(200);
    expect((await res.json()).trip.title).toBe("Tokyo");
  });

  it("returns 404 when missing", async () => {
    mockGet.mockResolvedValue(null);
    const res = await app.request("/api/trips/nope");
    expect(res.status).toBe(404);
  });

  it("rejects malformed slugs at the validator", async () => {
    const res = await app.request("/api/trips/UPPERCASE");
    expect(res.status).toBe(400);
    expect(mockGet).not.toHaveBeenCalled();
  });
});

// Helper: shape returned by getTripBySlug. Tests below only care about
// ownerId and slug for the ownership branch, so the rest is filler.
const tripRow = (ownerId: string | null) => ({
  id: "t1",
  slug: "tokyo",
  title: "Tokyo",
  html: "<p>hi</p>",
  sourceFilename: null,
  ownerId,
  ownerName: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

describe("PATCH /api/trips/:slug", () => {
  it("anonymous trip — anyone may patch (free-for-all preserved)", async () => {
    mockGet.mockResolvedValue(tripRow(null));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "Updated", sourceFilename: null, updatedAt: new Date(),
    });
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Updated" }),
    });
    expect(res.status).toBe(200);
  });

  it("authed trip — anonymous caller gets 403", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Updated" }),
    });
    expect(res.status).toBe(403);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("authed trip — authed-but-not-owner caller gets 403", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u2" },
      body: JSON.stringify({ title: "Updated" }),
    });
    expect(res.status).toBe(403);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("authed trip — owner may patch", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "Updated", sourceFilename: null, updatedAt: new Date(),
    });
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ title: "Updated" }),
    });
    expect(res.status).toBe(200);
  });

  it("updates html + re-extracts title when no explicit title given", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "New Title", sourceFilename: null, updatedAt: new Date(),
    });
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>New Title</title><body>new</body>" }),
    });
    expect(res.status).toBe(200);
    expect(mockUpdate).toHaveBeenCalledWith("tokyo", {
      html: "<title>New Title</title><body>new</body>",
      title: "New Title",
      sourceFilename: undefined,
    });
  });

  it("explicit title in body overrides extraction", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "Override", sourceFilename: null, updatedAt: new Date(),
    });
    await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>From HTML</title>", title: "Override" }),
    });
    expect(mockUpdate.mock.calls[0][1].title).toBe("Override");
  });

  it("title-only update (no html) leaves title-passthrough explicit", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "Just A Rename", sourceFilename: null, updatedAt: new Date(),
    });
    await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ title: "Just A Rename" }),
    });
    expect(mockUpdate.mock.calls[0][1]).toEqual({
      html: undefined,
      title: "Just A Rename",
      sourceFilename: undefined,
    });
  });

  it("400 when the body has nothing to update", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  // SHAN-698: a blank title used to overwrite the stored one with spaces.
  it("a whitespace-only title is nothing to update, not a blank rename", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ title: "   " }),
    });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("a whitespace-only title next to new html re-extracts the title", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "New Title", sourceFilename: null, updatedAt: new Date(),
    });
    await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ html: "<title>New Title</title>", title: " " }),
    });
    expect(mockUpdate.mock.calls[0][1].title).toBe("New Title");
  });

  it("404 when slug missing", async () => {
    mockGet.mockResolvedValue(null);
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
      body: JSON.stringify({ title: "x" }),
    });
    expect(res.status).toBe(404);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("multipart upload replaces html + sourceFilename", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "Tokyo v2", sourceFilename: "tokyo_v2.html", updatedAt: new Date(),
    });
    const form = new FormData();
    form.append("file", new File(["<title>Tokyo v2</title>"], "tokyo_v2.html"));
    await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "X-Test-User": "u1" },
      body: form,
    });
    expect(mockUpdate.mock.calls[0][1]).toMatchObject({
      title: "Tokyo v2",
      sourceFilename: "tokyo_v2.html",
    });
  });
});

describe("DELETE /api/trips/:slug", () => {
  it("anonymous trip — anyone may delete (free-for-all preserved)", async () => {
    mockGet.mockResolvedValue(tripRow(null));
    mockDelete.mockResolvedValue(true);
    const res = await app.request("/api/trips/tokyo", { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(mockDelete).toHaveBeenCalledWith("tokyo");
  });

  it("authed trip — anonymous caller gets 403", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    const res = await app.request("/api/trips/tokyo", { method: "DELETE" });
    expect(res.status).toBe(403);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("authed trip — authed-but-not-owner caller gets 403", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    const res = await app.request("/api/trips/tokyo", {
      method: "DELETE",
      headers: { "X-Test-User": "u2" },
    });
    expect(res.status).toBe(403);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("authed trip — owner may delete", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockDelete.mockResolvedValue(true);
    const res = await app.request("/api/trips/tokyo", {
      method: "DELETE",
      headers: { "X-Test-User": "u1" },
    });
    expect(res.status).toBe(204);
    expect(mockDelete).toHaveBeenCalledWith("tokyo");
  });

  it("404 when slug missing", async () => {
    mockGet.mockResolvedValue(null);
    const res = await app.request("/api/trips/tokyo", { method: "DELETE" });
    expect(res.status).toBe(404);
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe("PAT handling on trip writes (SHAN-588)", () => {
  const created = {
    id: "t1", slug: "tokyo", title: "Tokyo", sourceFilename: null, createdAt: new Date(),
  };
  const postBody = JSON.stringify({ html: "<title>Tokyo</title>" });

  it("POST with a PAT lacking trips:write is 403 and creates nothing", async () => {
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer pat_live",
        "X-Test-User": "u1",
        "X-Test-Scopes": "reactions:write",
      },
      body: postBody,
    });
    expect(res.status).toBe(403);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("POST with a trips:write PAT is attributed to its owner", async () => {
    mockCreate.mockResolvedValue(created);
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer pat_live",
        "X-Test-User": "u1",
        "X-Test-Scopes": "trips:write",
      },
      body: postBody,
    });
    expect(res.status).toBe(201);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ ownerId: "u1" }), TX);
  });

  it("POST with a revoked PAT is 401, not an ownerless upload", async () => {
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer pat_revoked" },
      body: postBody,
    });
    expect(res.status).toBe(401);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockFindDuplicate).not.toHaveBeenCalled();
  });

  it("POST with a stale browser JWT still uploads anonymously", async () => {
    mockCreate.mockResolvedValue(created);
    const res = await app.request("/api/trips", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer eyJ.stale.jwt" },
      body: postBody,
    });
    expect(res.status).toBe(201);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ ownerId: null }), TX);
  });

  it("PATCH of an anonymous trip with a revoked PAT is 401", async () => {
    mockGet.mockResolvedValue(tripRow(null));
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: "Bearer pat_revoked" },
      body: JSON.stringify({ title: "Hijacked" }),
    });
    expect(res.status).toBe(401);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("DELETE of an anonymous trip with a revoked PAT is 401", async () => {
    mockGet.mockResolvedValue(tripRow(null));
    const res = await app.request("/api/trips/tokyo", {
      method: "DELETE",
      headers: { Authorization: "Bearer pat_revoked" },
    });
    expect(res.status).toBe(401);
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe("NUL bytes in multipart trip uploads (SHAN-602)", () => {
  // rejectNul only reads JSON bodies, so before this the multipart path handed
  // a NUL straight to Postgres and answered 500 to an anonymous caller.
  const nulForm = (field: "html" | "title" | "filename") => {
    const form = new FormData();
    const html = field === "html" ? "<title>Tokyo</title>a\0b" : "<title>Tokyo</title>";
    const name = field === "filename" ? "to\0kyo.html" : "tokyo.html";
    form.append("file", new File([html], name, { type: "text/html" }));
    if (field === "title") form.append("title", "Tok\0yo");
    return form;
  };

  for (const field of ["html", "title", "filename"] as const) {
    it(`POST answers 400 for a NUL in the ${field}, before any query`, async () => {
      const res = await app.request("/api/trips", { method: "POST", body: nulForm(field) });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.details).toEqual([
        { path: field, message: "Contains a NUL byte, which cannot be stored" },
      ]);
      expect(mockFindDuplicate).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it(`PATCH answers 400 for a NUL in the ${field} and writes nothing`, async () => {
      mockGet.mockResolvedValue(tripRow(null));
      const res = await app.request("/api/trips/tokyo", { method: "PATCH", body: nulForm(field) });
      expect(res.status).toBe(400);
      expect((await res.json()).details[0].path).toBe(field);
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  }
});

describe("blank itineraries (SHAN-733)", () => {
  // The multipart path checked only the 10 MB ceiling, so a zero-byte file
  // published a blank trip on POST and erased the itinerary on PATCH.
  const fileForm = (html: string) => {
    const form = new FormData();
    form.append("file", new File([html], "tokyo.html", { type: "text/html" }));
    return form;
  };
  const jsonInit = (method: string, html: string) => ({
    method,
    headers: { "Content-Type": "application/json", "X-Test-User": "u1" },
    body: JSON.stringify({ html }),
  });
  const blanks = { "zero-byte": "", "whitespace-only": " \n\t " };

  for (const [name, html] of Object.entries(blanks)) {
    it(`POST refuses a ${name} multipart file before any query`, async () => {
      const res = await app.request("/api/trips", {
        method: "POST",
        headers: { "X-Test-User": "u1" },
        body: fileForm(html),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/itinerary is empty/);
      expect(body.details).toEqual([{ path: "html", message: body.error }]);
      expect(mockFindDuplicate).not.toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it(`PATCH refuses a ${name} multipart file and leaves the trip alone`, async () => {
      mockGet.mockResolvedValue(tripRow("u1"));
      const res = await app.request("/api/trips/tokyo", {
        method: "PATCH",
        headers: { "X-Test-User": "u1" },
        body: fileForm(html),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).details[0].path).toBe("html");
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  }

  it("POST refuses whitespace-only JSON html", async () => {
    const res = await app.request("/api/trips", jsonInit("POST", "   "));
    expect(res.status).toBe(400);
    expect((await res.json()).details[0].path).toBe("html");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("PATCH refuses whitespace-only JSON html", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    const res = await app.request("/api/trips/tokyo", jsonInit("PATCH", "\n\n"));
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("stores html with surrounding whitespace as sent", async () => {
    mockCreate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "Tokyo", sourceFilename: null, createdAt: new Date(),
    });
    const html = "\n<title>Tokyo</title>\n";
    const res = await app.request("/api/trips", jsonInit("POST", html));
    expect(res.status).toBe(201);
    expect(mockCreate.mock.calls[0][0].html).toBe(html);
  });

  it("a title-only multipart PATCH is still allowed", async () => {
    mockGet.mockResolvedValue(tripRow("u1"));
    mockUpdate.mockResolvedValue({
      id: "t1", slug: "tokyo", title: "Renamed", sourceFilename: null, updatedAt: new Date(),
    });
    const form = new FormData();
    form.append("title", "Renamed");
    const res = await app.request("/api/trips/tokyo", {
      method: "PATCH",
      headers: { "X-Test-User": "u1" },
      body: form,
    });
    expect(res.status).toBe(200);
    expect(mockUpdate.mock.calls[0][1]).toMatchObject({ html: undefined, title: "Renamed" });
  });
});
