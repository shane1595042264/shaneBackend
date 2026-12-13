import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const m = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  del: vi.fn(),
}));

vi.mock("@/modules/wheels/repo", () => ({
  listWheelTemplates: m.list,
  getWheelTemplate: m.get,
  createWheelTemplate: m.create,
  updateWheelTemplate: m.update,
  deleteWheelTemplate: m.del,
}));
vi.mock("@/modules/shared/rate-limit", () => ({
  createPATRateLimit: () => async (_c: any, next: any) => {
    await next();
  },
}));
// Fake only the token resolution; keep the real requireScope so the PAT gate
// is exercised as shipped. X-Test-Scopes marks the caller as a PAT.
vi.mock("@/modules/auth/middleware", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/middleware")>();
  return {
    ...actual,
    requireAuth: async (c: any, next: any) => {
      const u = c.req.header("X-Test-User");
      if (!u) return c.json({ error: "auth" }, 401);
      const scopes = c.req.header("X-Test-Scopes");
      c.set("userId", u);
      c.set("tokenScopes", scopes === undefined ? null : scopes.split(",").filter(Boolean));
      await next();
    },
  };
});

import { wheelsRoutes } from "@/modules/wheels/routes";

beforeEach(() => vi.clearAllMocks());
const app = new Hono().route("/api/wheels", wheelsRoutes);

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const ROW = {
  id: ID,
  userId: "u1",
  name: "Weekly dinner",
  entries: ["Ramen", "Tacos", "Ramen"],
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  updatedAt: new Date("2026-12-02T11:30:00.000Z"),
};
const JSON_ROW = {
  id: ID,
  name: "Weekly dinner",
  entries: ["Ramen", "Tacos", "Ramen"],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-02T11:30:00.000Z",
};

const JWT = { "X-Test-User": "u1" };
const ENTRIES_PAT = { "X-Test-User": "u1", "X-Test-Scopes": "entries:write" };
const NARROW_PAT = { "X-Test-User": "u1", "X-Test-Scopes": "reactions:write,humor:write" };

function send(method: string, path: string, body?: unknown, headers: Record<string, string> = JWT) {
  return app.request(`/api/wheels${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("auth", () => {
  it.each([
    ["GET", ""],
    ["GET", `/${ID}`],
    ["POST", ""],
    ["PATCH", `/${ID}`],
    ["DELETE", `/${ID}`],
  ])("%s %s is 401 anonymous and 403 for a PAT without entries:write", async (method, path) => {
    const body = method === "GET" ? undefined : { name: "x", entries: ["a"] };
    expect((await send(method, path, body, {})).status).toBe(401);
    const res = await send(method, path, body, NARROW_PAT);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Token missing required scope: entries:write" });
    for (const fn of Object.values(m)) expect(fn).not.toHaveBeenCalled();
  });

  it("an entries:write PAT can read", async () => {
    m.list.mockResolvedValue([ROW]);
    const res = await send("GET", "", undefined, ENTRIES_PAT);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ templates: [JSON_ROW] });
    expect(m.list).toHaveBeenCalledWith("u1");
  });
});

describe("GET /:id", () => {
  it("returns the caller's template", async () => {
    m.get.mockResolvedValue(ROW);
    const res = await send("GET", `/${ID}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON_ROW);
    expect(m.get).toHaveBeenCalledWith(ID, "u1");
  });

  it("404s a missing or foreign id and 400s a non-uuid", async () => {
    m.get.mockResolvedValue(null);
    expect((await send("GET", `/${ID}`)).status).toBe(404);
    expect((await send("GET", "/not-a-uuid")).status).toBe(400);
  });
});

describe("POST /", () => {
  it("trims the name and every entry, keeps repeats, 201s", async () => {
    m.create.mockResolvedValue({ template: ROW });
    const res = await send("POST", "", { name: "  Weekly dinner ", entries: [" Ramen", "Tacos ", "Ramen"] });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(JSON_ROW);
    expect(m.create).toHaveBeenCalledWith({
      userId: "u1",
      name: "Weekly dinner",
      entries: ["Ramen", "Tacos", "Ramen"],
    });
  });

  it("409s a name the caller already uses, with the existing id", async () => {
    m.create.mockResolvedValue({ duplicateId: OTHER_ID });
    const res = await send("POST", "", { name: "weekly dinner", entries: ["a"] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "You already have a wheel with this name", id: OTHER_ID });
  });

  it.each([
    ["no name", { entries: ["a"] }],
    ["a blank name", { name: "   ", entries: ["a"] }],
    ["a 101-char name", { name: "n".repeat(101), entries: ["a"] }],
    ["no entries", { name: "x", entries: [] }],
    ["a blank entry", { name: "x", entries: ["a", "  "] }],
    ["a 201-char entry", { name: "x", entries: ["e".repeat(201)] }],
    ["101 entries", { name: "x", entries: Array.from({ length: 101 }, (_, i) => `d${i}`) }],
    ["a non-string entry", { name: "x", entries: [1] }],
  ])("400s %s", async (_label, body) => {
    expect((await send("POST", "", body)).status).toBe(400);
    expect(m.create).not.toHaveBeenCalled();
  });

  it("accepts the limits exactly", async () => {
    m.create.mockResolvedValue({ template: ROW });
    const entries = Array.from({ length: 100 }, () => "e".repeat(200));
    expect((await send("POST", "", { name: "n".repeat(100), entries })).status).toBe(201);
  });
});

describe("PATCH /:id", () => {
  it("passes only the fields sent", async () => {
    m.update.mockResolvedValue({ template: ROW });
    const res = await send("PATCH", `/${ID}`, { entries: [" Pho "] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON_ROW);
    expect(m.update).toHaveBeenCalledWith(ID, "u1", { entries: ["Pho"] });
  });

  it("400s an empty patch", async () => {
    expect((await send("PATCH", `/${ID}`, {})).status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("404s a missing template and 409s a rename onto another name", async () => {
    m.update.mockResolvedValueOnce(null);
    expect((await send("PATCH", `/${ID}`, { name: "Lunch" })).status).toBe(404);
    m.update.mockResolvedValueOnce({ duplicateId: OTHER_ID });
    const res = await send("PATCH", `/${ID}`, { name: "Lunch" });
    expect(res.status).toBe(409);
    expect((await res.json()).id).toBe(OTHER_ID);
  });
});

describe("DELETE /:id", () => {
  it("204s, then 404s once it is gone", async () => {
    m.del.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const ok = await send("DELETE", `/${ID}`);
    expect(ok.status).toBe(204);
    expect(m.del).toHaveBeenCalledWith(ID, "u1");
    expect((await send("DELETE", `/${ID}`)).status).toBe(404);
  });
});
