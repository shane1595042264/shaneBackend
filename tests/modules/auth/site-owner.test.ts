// Anyone can sign in with Google, so "signed in" must not be enough to put
// words on a public page. Every write that does runs through the real routes
// here with the real gate; only the sign-in and the database are stood in for.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

import { OPEN_WRITES } from "./open-writes";

const { dbTouched, isSiteOwner } = vi.hoisted(() => ({
  dbTouched: vi.fn(),
  isSiteOwner: vi.fn(async (id: string) => id === "owner"),
}));

vi.mock("@/cron/ingest", () => ({ ingestActivities: vi.fn() }));
vi.mock("@/modules/shared/llm", () => ({ generateText: vi.fn() }));
vi.mock("@/db/client", () => ({
  getPool: vi.fn(),
  getDb: () => ({}),
  pool: {},
  db: new Proxy({}, {
    get: (_t, prop) => () => {
      dbTouched(prop);
      throw new Error("db");
    },
  }),
}));
vi.mock("@/modules/courses/repo", async (original) => ({
  ...(await original<typeof import("@/modules/courses/repo")>()),
  isSiteOwner,
}));
vi.mock("@/modules/auth/middleware", async (original) => {
  const signIn = (required: boolean) => async (c: any, next: any) => {
    const user = c.req.header("X-Test-User") ?? null;
    if (required && !user) return c.json({ error: "Authentication required" }, 401);
    c.set("userId", user);
    c.set("tokenScopes", null);
    c.set("tokenId", null);
    await next();
  };
  const pass = () => async (_c: any, next: any) => { await next(); };
  return {
    ...(await original<typeof import("@/modules/auth/middleware")>()),
    requireAuth: signIn(true),
    optionalAuth: signIn(false),
    requireScope: pass,
    requireAnyScope: pass,
    requireBrowserSession: pass,
    requireAdmin: pass,
  };
});

const { blogRoutes } = await import("@/modules/blog/routes");
const { knowledgeRoutes } = await import("@/modules/knowledge/routes");
const { vocabularyRoutes } = await import("@/modules/vocabulary/routes");
const { scoreboardRoutes } = await import("@/modules/scoreboard/routes");
const { tripsRoutes } = await import("@/modules/trips/routes");
const { practiceRoutes } = await import("@/modules/practice/routes");
const { rngRoutes } = await import("@/modules/rng-capitalist/routes");
const { requireSiteOwner } = await import("@/modules/auth/site-owner");
const { jaysRoomRoutes } = await import("@/modules/jays-room/routes");
const { default: site } = await import("@/app");

const app = new Hono()
  .route("/blog", blogRoutes)
  .route("/knowledge", knowledgeRoutes)
  .route("/vocabulary", vocabularyRoutes)
  .route("/scoreboard", scoreboardRoutes)
  .route("/trips", tripsRoutes)
  .route("/practice", practiceRoutes)
  .route("/rng", rngRoutes)
  .route("/jays-room", jaysRoomRoutes);
app.onError((_e, c) => c.json({ error: "past the gate" }, 500));

const ID = "11111111-1111-4111-8111-111111111111";
const WRITES: [string, string][] = [
  ["POST", "/blog/posts"],
  ["PATCH", "/blog/posts/a-post"],
  ["POST", "/blog/posts/a-post/revert"],
  ["DELETE", "/blog/posts/a-post"],
  ["POST", "/knowledge/notes"],
  ["POST", "/knowledge/entries"],
  ["PUT", `/knowledge/entries/${ID}`],
  ["DELETE", `/knowledge/entries/${ID}`],
  ["POST", "/knowledge/entries/bulk-delete"],
  ["POST", `/knowledge/entries/${ID}/enrich`],
  ["POST", "/knowledge/connections"],
  ["DELETE", `/knowledge/connections/${ID}`],
  ["POST", "/knowledge/recite/deck"],
  ["POST", `/knowledge/entries/${ID}/recite`],
  ["POST", `/knowledge/entries/${ID}/dance`],
  ["PUT", `/practice/prescriptions/${ID}`],
  ["DELETE", `/practice/prescriptions/${ID}`],
  ["POST", "/vocabulary/words"],
  ["PUT", `/vocabulary/words/${ID}`],
  ["DELETE", `/vocabulary/words/${ID}`],
  ["POST", `/vocabulary/words/${ID}/enrich`],
  ["POST", "/vocabulary/connections"],
  ["DELETE", `/vocabulary/connections/${ID}`],
  ["POST", "/scoreboard/games"],
  ["PATCH", `/scoreboard/games/${ID}`],
  ["DELETE", `/scoreboard/games/${ID}`],
  ["POST", "/scoreboard/players"],
  ["PATCH", `/scoreboard/players/${ID}`],
  ["DELETE", `/scoreboard/players/${ID}`],
  ["POST", "/scoreboard/matches"],
  ["PATCH", `/scoreboard/matches/${ID}`],
  ["PATCH", `/scoreboard/matches/${ID}/score`],
  ["POST", `/scoreboard/matches/${ID}/finish`],
  ["POST", `/scoreboard/matches/${ID}/reopen`],
  ["DELETE", `/scoreboard/matches/${ID}`],
  ["POST", "/trips"],
  ["PATCH", "/trips/a-trip"],
  ["DELETE", "/trips/a-trip"],
  ["POST", "/rng/plaid/link-token"],
  ["POST", "/rng/plaid/exchange"],
  ["PUT", "/jays-room"],
  ["PATCH", "/jays-room"],
];

const send = (method: string, path: string, user?: string, body: unknown = {}) =>
  app.request(path, {
    method,
    headers: { "Content-Type": "application/json", ...(user ? { "X-Test-User": user } : {}) },
    body: method === "DELETE" ? undefined : JSON.stringify(body),
  });

beforeEach(() => dbTouched.mockClear());

describe("only the site's owner writes public pages", () => {
  it.each(WRITES)("%s %s refuses a stranger who signed in", async (method, path) => {
    const res = await send(method, path, "stranger");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "site_owner_required" });
    expect(dbTouched).not.toHaveBeenCalled();
  });

  it.each(WRITES)("%s %s refuses a signed-out caller", async (method, path) => {
    expect((await send(method, path)).status).toBe(401);
    expect(dbTouched).not.toHaveBeenCalled();
  });

  it.each(WRITES)("%s %s lets the owner past the gate", async (method, path) => {
    const res = await send(method, path, "owner");
    expect([401, 403]).not.toContain(res.status);
  });

  it("a complete blog post from a stranger is refused, and the owner's reaches the database", async () => {
    const post = { title: "Hello", content: "A whole post", status: "published" };
    expect((await send("POST", "/blog/posts", "stranger", post)).status).toBe(403);
    expect(dbTouched).not.toHaveBeenCalled();
    await send("POST", "/blog/posts", "owner", post);
    expect(dbTouched).toHaveBeenCalled();
  });

  // The whole app, every module. A new write route fails here until it carries
  // requireSiteOwner or has a line, with its reason, in open-writes.ts.
  it("every write route in the app is owner-only or open on purpose", () => {
    const gated = new Map<string, boolean>();
    for (const r of site.routes) {
      if (r.method === "GET") continue;
      // app.use() and app.all() both register as ALL. Only middleware takes next.
      if (r.method === "ALL" && r.handler.length > 1) continue;
      const key = `${r.method} ${r.path}`;
      gated.set(key, (gated.get(key) ?? false) || (r.handler as unknown) === requireSiteOwner);
    }
    const ownerOnly = [...gated].filter(([, g]) => g).map(([k]) => k);
    const open = [...gated].filter(([, g]) => !g).map(([k]) => k);
    expect(open.sort()).toEqual(Object.keys(OPEN_WRITES).sort());
    for (const [route, why] of Object.entries(OPEN_WRITES)) {
      expect(why.trim().length, route).toBeGreaterThan(10);
      expect(why, route).not.toContain("\n");
    }
    // And each owner-only one is exercised above, through its real route.
    const shape = (p: string) => p.replace(/\/$/, "").replace(/:\w+/g, ":x");
    expect(ownerOnly.map((k) => shape(k.replace("/api/", "/"))).sort()).toEqual(
      WRITES.map(([m, p]) => `${m} ${shape(p.replaceAll(ID, ":id").replace(/a-(post|trip)/, ":slug"))}`).sort(),
    );
  });
});
