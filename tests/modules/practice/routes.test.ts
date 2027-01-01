import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const mocks = vi.hoisted(() => ({
  prescriptions: { get: vi.fn(), owner: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
  locations: { list: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
  sessions: { create: vi.fn(), getById: vi.fn(), list: vi.fn(), markCompleted: vi.fn(), delete: vi.fn() },
  sessionItems: { list: vi.fn(), sync: vi.fn() },
  generator: vi.fn(),
  items: { listPracticeable: vi.fn(), getProgress: vi.fn() },
  settings: { get: vi.fn(), update: vi.fn() },
}));

vi.mock("@/modules/practice/prescription-repo", () => ({ getPrescription: mocks.prescriptions.get, getPrescriptionItemOwner: mocks.prescriptions.owner, upsertPrescription: mocks.prescriptions.upsert, deletePrescription: mocks.prescriptions.delete }));
vi.mock("@/modules/practice/locations-repo", () => ({ listLocations: mocks.locations.list, upsertLocation: mocks.locations.upsert, deleteLocation: mocks.locations.delete, normalizeLocationName: (s: string) => s.trim().toLowerCase() }));
vi.mock("@/modules/practice/sessions-repo", () => ({ createSession: mocks.sessions.create, getSessionById: mocks.sessions.getById, listSessions: mocks.sessions.list, markSessionCompleted: mocks.sessions.markCompleted, deleteSession: mocks.sessions.delete }));
vi.mock("@/modules/practice/session-items-repo", () => ({ listItemsForSession: mocks.sessionItems.list, syncSessionItem: mocks.sessionItems.sync }));
vi.mock("@/modules/practice/generator", () => ({ generateSessionItems: mocks.generator }));
vi.mock("@/modules/practice/items-repo", () => ({ listPracticeableItems: mocks.items.listPracticeable, getItemProgressDetail: mocks.items.getProgress }));
vi.mock("@/modules/practice/settings-repo", () => ({ getSettings: mocks.settings.get, updateSettings: mocks.settings.update }));

// The gate has its own suite: tests/modules/auth/site-owner.test.ts.
vi.mock("@/modules/auth/site-owner", () => ({
  requireSiteOwner: async (_c: any, next: any) => { await next(); },
}));
vi.mock("@/modules/auth/middleware", () => ({
  optionalAuth: async (c: any, next: any) => { c.set("userId", c.req.header("X-Test-User") ?? null); c.set("tokenScopes", null); await next(); },
  requireAuth: async (c: any, next: any) => { const u = c.req.header("X-Test-User"); if (!u) return c.json({ error: "auth" }, 401); c.set("userId", u); c.set("tokenScopes", null); await next(); },
  requireScope: () => async (_c: any, next: any) => { await next(); },
  requireAdmin: () => async (_c: any, next: any) => { await next(); },
}));

import { practiceRoutes } from "@/modules/practice/routes";

beforeEach(() => vi.clearAllMocks());
const app = new Hono().route("/api/practice", practiceRoutes);
const UUID = "11111111-1111-1111-1111-111111111111";

describe("PUT /prescriptions/:itemId", () => {
  const put = (user: string) =>
    app.request(`/api/practice/prescriptions/${UUID}`, { method: "PUT", headers: { "Content-Type": "application/json", "X-Test-User": user }, body: JSON.stringify({ setMode: "reps", setSize: 5, restSeconds: 30 }) });

  it("upserts and returns the prescription", async () => {
    mocks.prescriptions.owner.mockResolvedValue({ createdBy: "u1" });
    mocks.prescriptions.upsert.mockResolvedValue({ id: "p1", itemId: UUID, setMode: "time", setSize: 60, restSeconds: 30 });
    const res = await app.request(`/api/practice/prescriptions/${UUID}`, { method: "PUT", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ setMode: "time", setSize: 60, restSeconds: 30 }) });
    expect(res.status).toBe(200);
    expect(mocks.prescriptions.upsert).toHaveBeenCalled();
  });
  it("400 on invalid set_size", async () => {
    const res = await app.request(`/api/practice/prescriptions/${UUID}`, { method: "PUT", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ setMode: "time", setSize: -1, restSeconds: 30 }) });
    expect(res.status).toBe(400);
  });

  // SHAN-589: the card's ownership rule, and no FK-violation 500.
  it("404s an id that is not a card, without writing", async () => {
    mocks.prescriptions.owner.mockResolvedValue(null);
    const res = await put("u1");
    expect(res.status).toBe(404);
    expect(mocks.prescriptions.upsert).not.toHaveBeenCalled();
  });
  it("403s someone else's card, without writing", async () => {
    mocks.prescriptions.owner.mockResolvedValue({ createdBy: "u2" });
    const res = await put("u1");
    expect(res.status).toBe(403);
    expect(mocks.prescriptions.upsert).not.toHaveBeenCalled();
  });
  it("lets the owner configure a legacy ownerless card", async () => {
    mocks.prescriptions.owner.mockResolvedValue({ createdBy: null });
    mocks.prescriptions.upsert.mockResolvedValue({ id: "p1", itemId: UUID, setMode: "reps", setSize: 5, restSeconds: 30 });
    const res = await put("u1");
    expect(res.status).toBe(200);
    expect(mocks.prescriptions.upsert).toHaveBeenCalledWith(UUID, "u1", { setMode: "reps", setSize: 5, restSeconds: 30 });
  });
});

describe("DELETE /prescriptions/:itemId", () => {
  const del = (user: string) =>
    app.request(`/api/practice/prescriptions/${UUID}`, { method: "DELETE", headers: { "X-Test-User": user } });

  it("deletes the owner's prescription", async () => {
    mocks.prescriptions.owner.mockResolvedValue({ createdBy: "u1" });
    mocks.prescriptions.delete.mockResolvedValue(true);
    const res = await del("u1");
    expect(res.status).toBe(204);
    expect(mocks.prescriptions.delete).toHaveBeenCalledWith(UUID);
  });
  it("404s an id that is not a card", async () => {
    mocks.prescriptions.owner.mockResolvedValue(null);
    const res = await del("u1");
    expect(res.status).toBe(404);
    expect(mocks.prescriptions.delete).not.toHaveBeenCalled();
  });
  it("403s someone else's card, without deleting", async () => {
    mocks.prescriptions.owner.mockResolvedValue({ createdBy: "u2" });
    const res = await del("u1");
    expect(res.status).toBe(403);
    expect(mocks.prescriptions.delete).not.toHaveBeenCalled();
  });
  it("404s an owned card that has no prescription", async () => {
    mocks.prescriptions.owner.mockResolvedValue({ createdBy: "u1" });
    mocks.prescriptions.delete.mockResolvedValue(false);
    const res = await del("u1");
    expect(res.status).toBe(404);
  });
});

describe("POST /sessions (generator mode)", () => {
  it("422 when generator finds no items", async () => {
    mocks.generator.mockResolvedValue([]);
    const res = await app.request("/api/practice/sessions", { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ nItemsRequested: 5 }) });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("no_items_match");
  });
  it("creates a session with the generated items", async () => {
    mocks.generator.mockResolvedValue([{ itemId: "i1", prescription: { setMode: "time", setSize: 60, restSeconds: 30 } }]);
    mocks.sessions.create.mockResolvedValue({ session: { id: "s1", userId: "u1", nItemsRequested: 1 }, itemIds: ["si1"] });
    const res = await app.request("/api/practice/sessions", { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ nItemsRequested: 1, categoryFilter: "dance_move" }) });
    expect(res.status).toBe(201);
  });
});

describe("POST /sessions (explicit mode)", () => {
  it("rejects when an item has no prescription", async () => {
    mocks.prescriptions.get.mockResolvedValue(null);
    const res = await app.request("/api/practice/sessions", { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ itemIds: [UUID] }) });
    expect(res.status).toBe(400);
  });
});

describe("POST /locations", () => {
  // SHAN-434: name is trimmed at the validator.
  it("400 on a whitespace-only name without hitting the repo", async () => {
    const res = await app.request("/api/practice/locations", { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ name: "   " }) });
    expect(res.status).toBe(400);
    expect(mocks.locations.upsert).not.toHaveBeenCalled();
  });
  it("trims surrounding whitespace before upserting", async () => {
    mocks.locations.upsert.mockResolvedValue({ id: "loc1", name: "Gym", normalized: "gym" });
    const res = await app.request("/api/practice/locations", { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ name: "  Gym  " }) });
    expect(res.status).toBe(201);
    expect(mocks.locations.upsert).toHaveBeenCalledWith("u1", "Gym");
  });
});

describe("POST /session-items/:id/sync", () => {
  it("accepts a sendBeacon-shaped body", async () => {
    mocks.sessionItems.sync.mockResolvedValue({ id: "si1", setsCompleted: 3 });
    const res = await app.request(`/api/practice/session-items/${UUID}/sync`, { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ setsCompleted: 3, timerState: { phase: "rest", status: "running", currentSet: 4, elapsedSeconds: 0 } }) });
    expect(res.status).toBe(200);
  });
  it("404 when not owned by caller", async () => {
    mocks.sessionItems.sync.mockResolvedValue(null);
    const res = await app.request(`/api/practice/session-items/${UUID}/sync`, { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ setsCompleted: 1 }) });
    expect(res.status).toBe(404);
  });
  // SHAN-434: a whitespace-only locationName collapses to null (no location)
  // rather than persisting blank padding on the session item.
  it("collapses a whitespace-only locationName to null in the patch", async () => {
    mocks.sessionItems.sync.mockResolvedValue({ id: "si1" });
    const res = await app.request(`/api/practice/session-items/${UUID}/sync`, { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ locationName: "   " }) });
    expect(res.status).toBe(200);
    expect(mocks.sessionItems.sync).toHaveBeenCalledWith(UUID, "u1", expect.objectContaining({ locationName: null }));
  });
  // SHAN-735: a locationId that is not the caller's is a 400, not an FK 500.
  it("400 when the locationId is not one of the caller's locations", async () => {
    mocks.sessionItems.sync.mockResolvedValue("unknown_location");
    const res = await app.request(`/api/practice/session-items/${UUID}/sync`, { method: "POST", headers: { "Content-Type": "application/json", "X-Test-User": "u1" }, body: JSON.stringify({ locationId: UUID }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/locationId/);
  });
});

describe("GET /items", () => {
  it("returns the joined view", async () => {
    mocks.items.listPracticeable.mockResolvedValue([{ itemId: "i1", word: "X", totalStrikes: 3 }]);
    const res = await app.request("/api/practice/items", { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(200);
    expect((await res.json()).items).toHaveLength(1);
  });
  it("200 and passes a valid ?category through to the repo", async () => {
    mocks.items.listPracticeable.mockResolvedValue([]);
    const res = await app.request("/api/practice/items?category=verbs", { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(200);
    expect(mocks.items.listPracticeable).toHaveBeenCalledWith(expect.objectContaining({ categoryFilter: "verbs" }));
  });
  it("400 on an oversized ?category (>100 chars)", async () => {
    mocks.items.listPracticeable.mockClear();
    const res = await app.request(`/api/practice/items?category=${"x".repeat(101)}`, { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(400);
    expect(mocks.items.listPracticeable).not.toHaveBeenCalled();
  });
});

describe("GET /sessions/preview", () => {
  it("200 with a valid ?n", async () => {
    mocks.generator.mockResolvedValue([{ itemId: "i1", prescription: { setMode: "time", setSize: 60, restSeconds: 30 } }]);
    const res = await app.request("/api/practice/sessions/preview?n=3", { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(200);
    expect(mocks.generator).toHaveBeenCalledWith(expect.objectContaining({ n: 3 }));
  });
  it("defaults n to 5 when omitted", async () => {
    mocks.generator.mockResolvedValue([]);
    const res = await app.request("/api/practice/sessions/preview", { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(200);
    expect(mocks.generator).toHaveBeenCalledWith(expect.objectContaining({ n: 5 }));
  });
  it("400 on non-numeric ?n", async () => {
    const res = await app.request("/api/practice/sessions/preview?n=abc", { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(400);
    expect(mocks.generator).not.toHaveBeenCalled();
  });
  it("400 on negative ?n", async () => {
    const res = await app.request("/api/practice/sessions/preview?n=-1", { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(400);
  });
  it("400 on out-of-range ?n", async () => {
    const res = await app.request("/api/practice/sessions/preview?n=999", { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(400);
  });
});

describe("GET /items/:itemId/progress", () => {
  it("404 when item not found", async () => {
    mocks.items.getProgress.mockResolvedValue(null);
    const res = await app.request(`/api/practice/items/${UUID}/progress`, { headers: { "X-Test-User": "u1" } });
    expect(res.status).toBe(404);
  });
});
