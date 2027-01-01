// Every route that spends the site owner's money or quota counts browser
// sessions as well as tokens, per account. The requests run through the real
// app; only the sign-in, the database and the paid services are stood in for.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { __resetRateLimitBuckets } from "@/modules/shared/rate-limit";

vi.mock("@/cron/ingest", () => ({ ingestActivities: vi.fn() }));
vi.mock("@/modules/shared/llm", () => ({
  generateText: vi.fn().mockRejectedValue(new Error("no model in tests")),
  generateSmallText: vi.fn().mockRejectedValue(new Error("no model in tests")),
}));
vi.mock("@/db/client", () => ({
  getPool: vi.fn(),
  getDb: () => ({}),
  pool: {},
  db: new Proxy({}, { get: () => () => { throw new Error("db"); } }),
}));
vi.mock("@/modules/courses/repo", async (original) => ({
  ...(await original<typeof import("@/modules/courses/repo")>()),
  isSiteOwner: async () => true,
}));
vi.mock("@/modules/auth/middleware", async (original) => {
  const signIn = async (c: any, next: any) => {
    c.set("userId", c.req.header("X-Test-User") ?? null);
    c.set("tokenScopes", null);
    c.set("tokenId", null); // a browser session
    await next();
  };
  const pass = () => async (_c: any, next: any) => { await next(); };
  return {
    ...(await original<typeof import("@/modules/auth/middleware")>()),
    requireAuth: signIn,
    optionalAuth: signIn,
    requireScope: pass,
    requireAnyScope: pass,
    requireBrowserSession: pass,
  };
});
vi.mock("@/modules/journal/access-middleware", async (original) => ({
  ...(await original<typeof import("@/modules/journal/access-middleware")>()),
  requireJournalMembership: async (_c: any, next: any) => { await next(); },
}));

const { default: app } = await import("@/app");
const ID = "11111111-1111-4111-8111-111111111111";

// [method, path, calls allowed in a minute, body]
const PAID: [string, string, number, unknown?][] = [
  ["POST", "/api/rng/evaluate", 10],
  ["GET", "/api/rng/budget", 10],
  ["POST", "/api/courses", 10],
  ["POST", `/api/courses/${ID}/reclassify`, 10],
  ["PUT", `/api/courses/${ID}/content`, 60],
  ["POST", `/api/courses/${ID}/review`, 5],
  ["POST", `/api/courses/${ID}/lessons/l1/steps/0/recite`, 60],
  ["POST", `/api/courses/${ID}/exams/l1`, 10],
  ["POST", `/api/courses/${ID}/recall`, 10],
  ["POST", "/api/trip-groups/tokyo/itinerary/consolidate", 5],
  ["PUT", "/api/trip-groups/tokyo/itinerary", 30],
  ["POST", `/api/trip-groups/tokyo/itinerary/suggestions/${ID}/approve`, 30],
  ["POST", "/api/trip-groups/tokyo/itinerary/photos/unsplash-fill", 30],
  ["POST", "/api/knowledge/notes", 30, { text: "a note" }],
  ["POST", "/api/knowledge/notes", 5, { notes: [{ text: "a note" }] }],
  ["POST", "/api/knowledge/entries", 30],
  ["POST", `/api/knowledge/entries/${ID}/enrich`, 10],
  ["POST", `/api/knowledge/entries/${ID}/recite`, 60],
  ["POST", "/api/vocabulary/words", 30],
  ["POST", `/api/vocabulary/words/${ID}/enrich`, 10],
  ["POST", "/api/reader-notes", 30],
  ["POST", "/api/journal/entries/2026-12-31/comments", 30],
];

const send = (method: string, path: string, user: string, body: unknown = {}) =>
  app.request(path, {
    method,
    headers: { "Content-Type": "application/json", "X-Test-User": user },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  __resetRateLimitBuckets();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("paid routes count browser sessions", () => {
  it.each(PAID)("%s %s stops a browser session after %i in a minute", async (method, path, limit, body) => {
    for (let i = 0; i < limit; i++) expect((await send(method, path, "ava", body)).status).not.toBe(429);
    expect((await send(method, path, "ava", body)).status).toBe(429);
    // Another account has its own budget.
    expect((await send(method, path, "ben", body)).status).not.toBe(429);
  });
});

// A new file that calls a paid service fails here until someone has checked
// that every route reaching it is limited, and added it to both lists.
it("only these files reach a paid service", () => {
  const src = join(__dirname, "../../../src");
  const found = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts") && f !== "modules/shared/llm.ts")
    .filter((f) => /["'](@\/modules\/shared\/llm|\.\/llm|plaid)["']|api\.unsplash\.com/.test(readFileSync(join(src, f), "utf8")))
    .sort();
  expect(found).toEqual([
    "app.ts", // GET /api/admin/test-llm: an admin token
    "modules/courses/classifier.ts",
    "modules/courses/review.ts",
    "modules/knowledge/classifier.ts",
    "modules/knowledge/recite.ts",
    "modules/rng-capitalist/classifier.ts",
    "modules/rng-capitalist/plaid.ts",
    "modules/rng-capitalist/routes.ts",
    "modules/trip-groups/consolidator.ts",
    "modules/trip-groups/unsplash.ts",
    "modules/vocabulary/ai-enricher.ts",
  ]);
});
