// Anyone can sign in with Google, so "signed in" must not be enough to put
// words on a public page. Every write that does runs through the real routes
// here with the real gate; only the sign-in and the database are stood in for.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const { dbTouched, isSiteOwner } = vi.hoisted(() => ({
  dbTouched: vi.fn(),
  isSiteOwner: vi.fn(async (id: string) => id === "owner"),
}));

vi.mock("@/db/client", () => ({
  db: new Proxy({}, {
    get: (_t, prop) => () => {
      dbTouched(prop);
      throw new Error("db");
    },
  }),
}));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner }));
vi.mock("@/modules/auth/middleware", () => {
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

const app = new Hono()
  .route("/blog", blogRoutes)
  .route("/knowledge", knowledgeRoutes)
  .route("/vocabulary", vocabularyRoutes)
  .route("/scoreboard", scoreboardRoutes)
  .route("/trips", tripsRoutes);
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

  // A new write route on these modules has to be added above, and so gated.
  it("covers every write except comments, reactions and the caller's own recall records", () => {
    const open = /comments|reactions|recite|\/dance$|memor/;
    const shape = (p: string) => p.replace(/\/$/, "").replace(/:\w+/g, ":x");
    const registered = new Set(
      app.routes
        .filter((r) => !["GET", "ALL"].includes(r.method) && !open.test(r.path))
        .map((r) => `${r.method} ${shape(r.path)}`),
    );
    const covered = new Set(
      WRITES.map(([m, p]) => `${m} ${shape(p.replaceAll(ID, ":id").replace(/a-(post|trip)/, ":slug"))}`),
    );
    expect([...registered].sort()).toEqual([...covered].sort());
  });
});
