import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { __resetRateLimitBuckets } from "@/modules/shared/rate-limit";

const { mockSelect, mockSelectDistinct, mockInsert, mockDelete, mockUpdate, mockExecute, mockTransaction, mockSql } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockSelectDistinct: vi.fn(),
  mockTransaction: vi.fn(),
  mockInsert: vi.fn(),
  mockDelete: vi.fn(),
  mockUpdate: vi.fn(),
  mockExecute: vi.fn(),
  // Records the raw template fragments so tests can assert what SQL the
  // route attempted to emit (e.g. "->>'app'" for the source.app filter).
  mockSql: vi.fn((strings: unknown, ..._values: unknown[]) => {
    const raw = Array.isArray((strings as TemplateStringsArray)?.raw)
      ? (strings as TemplateStringsArray).raw.join("?")
      : String(strings);
    return { __sql: raw };
  }),
}));

// The owner gate has its own suite: tests/modules/auth/site-owner.test.ts.
vi.mock("@/modules/auth/site-owner", () => ({
  requireSiteOwner: async (_c: any, next: any) => { await next(); },
}));

vi.mock("@/modules/knowledge/classifier", () => ({
  classifyNote: vi.fn(),
}));

vi.mock("@/modules/knowledge/bilibili", () => ({
  postToBilibili: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/db/client", () => ({
  db: {
    insert: mockInsert,
    select: mockSelect,
    selectDistinct: mockSelectDistinct,
    delete: mockDelete,
    update: mockUpdate,
    execute: mockExecute,
    transaction: mockTransaction,
  },
}));

vi.mock("@/db/schema", () => ({
  vocabWords: {
    id: "vocabWords.id",
    createdBy: "vocabWords.createdBy",
    memorizationLocations: "vocabWords.memorizationLocations",
    longTermMemorized: "vocabWords.longTermMemorized",
  },
  vocabConnections: {},
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: { c, v } })),
  ne: vi.fn((c: unknown, v: unknown) => ({ ne: { c, v } })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
  desc: vi.fn((c: unknown) => ({ c, dir: "desc" })),
  ilike: vi.fn(),
  sql: mockSql,
  inArray: vi.fn((c: unknown, vs: unknown[]) => ({ inArray: { c, vs } })),
}));

// X-Test-Token (or legacy X-Test-Token-Id) presence flips JWT -> PAT (sets
// tokenId). X-Test-Scopes is a CSV mapped to tokenScopes; requireScope reads
// it. JWT requests (no token header) keep tokenScopes null and bypass scope
// checks, matching the production middleware contract.
vi.mock("@/modules/auth/middleware", () => ({
  optionalAuth: async (c: any, next: any) => {
    c.set("userId", c.req.header("X-Test-User") ?? null);
    const token = c.req.header("X-Test-Token") ?? c.req.header("X-Test-Token-Id");
    const scopes = c.req.header("X-Test-Scopes");
    c.set("tokenScopes", token ? (scopes ? scopes.split(",") : []) : (scopes ? scopes.split(",") : null));
    c.set("tokenId", token ?? null);
    await next();
  },
  requireAuth: async (c: any, next: any) => {
    const u = c.req.header("X-Test-User");
    if (!u) return c.json({ error: "auth" }, 401);
    c.set("userId", u);
    const token = c.req.header("X-Test-Token") ?? c.req.header("X-Test-Token-Id");
    const scopes = c.req.header("X-Test-Scopes");
    c.set("tokenScopes", token ? (scopes ? scopes.split(",") : []) : (scopes ? scopes.split(",") : null));
    c.set("tokenId", token ?? null);
    await next();
  },
  requireScope: (scope: string) => async (c: any, next: any) => {
    const scopes = c.get("tokenScopes") as string[] | null;
    if (scopes !== null && !scopes.includes(scope)) {
      return c.json({ error: `Token missing required scope: ${scope}` }, 403);
    }
    await next();
  },
}));

vi.mock("@/modules/vocabulary/ai-enricher", () => ({
  enrichWord: vi.fn(),
}));

import { knowledgeRoutes } from "@/modules/knowledge/routes";
import { enrichWord } from "@/modules/vocabulary/ai-enricher";
import { or } from "drizzle-orm";

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitBuckets();
  // SHAN-753: the key lock's transaction hands the route the same mocked builders.
  mockTransaction.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn({ select: mockSelect, insert: mockInsert, update: mockUpdate, execute: mockExecute })
  );
});

const app = new Hono().route("/api/knowledge", knowledgeRoutes);

function selectReturning(rows: unknown[]) {
  mockSelect.mockImplementation(() => ({
    from: () => ({
      where: () => Promise.resolve(rows),
    }),
  }));
}

function deleteReturning(rows: unknown[]) {
  mockDelete.mockImplementation(() => ({
    where: () => ({
      returning: () => Promise.resolve(rows),
    }),
  }));
}

function updateReturning(rows: unknown[]) {
  mockUpdate.mockImplementation(() => ({
    set: () => ({
      where: () => ({
        returning: () => Promise.resolve(rows),
      }),
    }),
  }));
}

function insertReturning(row: unknown) {
  const valuesFn = vi.fn(() => ({ returning: () => Promise.resolve([row]) }));
  mockInsert.mockImplementation(() => ({ values: valuesFn }));
  return valuesFn;
}

describe("DELETE /api/knowledge/entries/:id — ownership", () => {
  const validId = "11111111-1111-1111-1111-111111111111";

  it("returns 401 when unauthenticated", async () => {
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "DELETE",
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 when entry does not exist", async () => {
    selectReturning([]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "DELETE",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(404);
  });

  it("returns 403 when caller is not the creator", async () => {
    selectReturning([{ createdBy: "user-other" }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "DELETE",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(403);
  });

  it("allows delete when caller is the creator", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    deleteReturning([{ id: validId }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "DELETE",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(200);
  });

  it("allows delete on legacy entries (createdBy IS NULL)", async () => {
    selectReturning([{ createdBy: null }]);
    deleteReturning([{ id: validId }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "DELETE",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(200);
  });
});

describe("POST /api/knowledge/entries/bulk-delete", () => {
  const ownedId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const otherId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const legacyId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  const missingId = "dddddddd-dddd-dddd-dddd-dddddddddddd";

  it("returns 401 when unauthenticated", async () => {
    const res = await app.request(`/api/knowledge/entries/bulk-delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [ownedId] }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 400 on empty ids", async () => {
    const res = await app.request(`/api/knowledge/entries/bulk-delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "user-1" },
      body: JSON.stringify({ ids: [] }),
    });
    expect(res.status).toBe(400);
  });

  it("partitions ids into deleted / denied / notFound based on ownership", async () => {
    selectReturning([
      { id: ownedId, createdBy: "user-1" },
      { id: otherId, createdBy: "user-other" },
      { id: legacyId, createdBy: null },
    ]);
    deleteReturning([{ id: ownedId }, { id: legacyId }]);

    const res = await app.request(`/api/knowledge/entries/bulk-delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "user-1" },
      body: JSON.stringify({ ids: [ownedId, otherId, legacyId, missingId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deleted.sort()).toEqual([ownedId, legacyId].sort());
    expect(body.denied).toEqual([otherId]);
    expect(body.notFound).toEqual([missingId]);
  });

  it("returns empty deleted with denied populated when nothing is owned", async () => {
    selectReturning([{ id: otherId, createdBy: "user-other" }]);

    const res = await app.request(`/api/knowledge/entries/bulk-delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "user-1" },
      body: JSON.stringify({ ids: [otherId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deleted).toEqual([]);
    expect(body.denied).toEqual([otherId]);
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe("PUT /api/knowledge/entries/:id — ownership (SHAN-222)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";
  const body = JSON.stringify({ definition: "edited" });
  const jsonHeaders = { "Content-Type": "application/json" };

  it("returns 401 when unauthenticated", async () => {
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: jsonHeaders,
      body,
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 when entry does not exist", async () => {
    selectReturning([]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body,
    });
    expect(res.status).toBe(404);
  });

  it("returns 403 when caller is not the creator", async () => {
    selectReturning([{ createdBy: "user-other" }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body,
    });
    expect(res.status).toBe(403);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("allows edit when caller is the creator", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    updateReturning([{ id: validId, definition: "edited" }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body,
    });
    expect(res.status).toBe(200);
  });

  it("allows edit on legacy entries (createdBy IS NULL)", async () => {
    selectReturning([{ createdBy: null }]);
    updateReturning([{ id: validId, definition: "edited" }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body,
    });
    expect(res.status).toBe(200);
  });

  // SHAN-339: long_term_memorized is derived server-side from the normalized
  // location set, never trusted from the client.
  function captureUpdate() {
    const setFn = vi.fn(() => ({
      where: () => ({ returning: () => Promise.resolve([{ id: validId }]) }),
    }));
    mockUpdate.mockImplementation(() => ({ set: setFn }));
    return setFn;
  }

  it("derives long_term_memorized=false below 7 distinct locations and normalizes them", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const setFn = captureUpdate();
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ memorizationLocations: ["Cafe", "cafe", " Library "] }),
    });
    expect(res.status).toBe(200);
    const patch = setFn.mock.calls[0][0];
    expect(patch.memorizationLocations).toEqual(["Cafe", "Library"]);
    expect(patch.longTermMemorized).toBe(false);
  });

  it("derives long_term_memorized=true at 7 distinct locations", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const setFn = captureUpdate();
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({
        memorizationLocations: ["a", "b", "c", "d", "e", "f", "g"],
      }),
    });
    expect(res.status).toBe(200);
    const patch = setFn.mock.calls[0][0];
    expect(patch.longTermMemorized).toBe(true);
  });

  it("does not touch memorization columns when the field is absent", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const setFn = captureUpdate();
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ definition: "edited" }),
    });
    expect(res.status).toBe(200);
    const patch = setFn.mock.calls[0][0];
    expect(patch).not.toHaveProperty("memorizationLocations");
    expect(patch).not.toHaveProperty("longTermMemorized");
  });

  // SHAN-556: deltas are applied to the row as it stands, under FOR UPDATE, so a
  // place practice mode recorded after the client loaded the card survives.
  function deltaTransaction(storedLocations: unknown) {
    const forFn = vi.fn(() => Promise.resolve([{ locations: storedLocations }]));
    const setFn = vi.fn(() => ({
      where: () => ({ returning: () => Promise.resolve([{ id: validId }]) }),
    }));
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ for: forFn }) }) }),
      update: () => ({ set: setFn }),
    };
    mockTransaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    return { forFn, setFn };
  }

  it("adds a location on top of what the row holds now, under a row lock", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const { forFn, setFn } = deltaTransaction(["Gym"]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ addMemorizationLocations: ["PMG"] }),
    });
    expect(res.status).toBe(200);
    expect(forFn).toHaveBeenCalledWith("update");
    const patch = setFn.mock.calls[0][0];
    expect(patch.memorizationLocations).toEqual(["Gym", "PMG"]);
    expect(patch.longTermMemorized).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("removes case-insensitively and re-derives long_term_memorized", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const { setFn } = deltaTransaction(["a", "b", "c", "d", "e", "f", "g"]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ removeMemorizationLocations: ["G"] }),
    });
    expect(res.status).toBe(200);
    const patch = setFn.mock.calls[0][0];
    expect(patch.memorizationLocations).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(patch.longTermMemorized).toBe(false);
  });

  it("returns 404 when the row disappears before the lock is taken", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ for: () => Promise.resolve([]) }) }) }),
      update: vi.fn(),
    };
    mockTransaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ addMemorizationLocations: ["PMG"] }),
    });
    expect(res.status).toBe(404);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("rejects a full list combined with a delta (400)", async () => {
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ memorizationLocations: ["Gym"], addMemorizationLocations: ["PMG"] }),
    });
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("does not open a transaction for a plain edit", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    captureUpdate();
    await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ definition: "edited" }),
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  // SHAN-758: the editor writes the whole form back on Save, so updatedAt
  // (sitemap lastmod, /terms order) moves only when a written column differs
  // from the stored one. The CASE is decided inside the UPDATE.
  it("stamps updatedAt with a CASE over the written columns, not a Date", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const setFn = captureUpdate();
    await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ definition: "edited", labels: ["a"] }),
    });
    const patch = setFn.mock.calls[0][0];
    expect(patch.updatedAt).not.toBeInstanceOf(Date);
    expect(patch.updatedAt.__sql).toBe("case when ? then now() else ? end");
    const [predicates] = vi.mocked(or).mock.calls.slice(-1);
    expect(predicates.map((p) => (p as { __sql: string }).__sql)).toEqual([
      "? is distinct from ?",
      "? is distinct from ?::jsonb",
    ]);
  });

  it("compares the delta-applied locations, under the row lock", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const { setFn } = deltaTransaction(["Gym"]);
    await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body: JSON.stringify({ addMemorizationLocations: ["gym"] }),
    });
    const patch = setFn.mock.calls[0][0];
    expect(patch.updatedAt.__sql).toBe("case when ? then now() else ? end");
    expect(vi.mocked(or).mock.calls.slice(-1)[0]).toHaveLength(2);
  });
});

describe("GET /api/knowledge/entries — source.app filter (SHAN-189)", () => {
  // GET /entries uses a fuller chain (orderBy/limit/offset) plus a parallel
  // count query, so we need a richer mock than selectReturning above.
  function selectChain(rows: unknown[]) {
    const c: Record<string, unknown> = {};
    const t = Promise.resolve(rows);
    for (const m of ["from", "where", "orderBy", "limit", "offset"]) {
      c[m] = vi.fn(() => c);
    }
    Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
    return c;
  }

  function sqlSawAppFilter(): boolean {
    return mockSql.mock.calls.some(([strings]) => {
      const raw = Array.isArray((strings as TemplateStringsArray)?.raw)
        ? (strings as TemplateStringsArray).raw.join("?")
        : String(strings);
      return /->>'app'/.test(raw);
    });
  }

  it("emits the source.app filter when ?app=<value> is provided", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([{ id: "u1", word: "build", source: { app: "nibbler" } }]))
      .mockReturnValueOnce(selectChain([{ count: 1 }]));

    const res = await app.request("/api/knowledge/entries?app=nibbler");
    expect(res.status).toBe(200);
    expect(sqlSawAppFilter()).toBe(true);
  });

  it("does NOT emit the source.app filter when ?app is omitted", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ count: 0 }]));

    const res = await app.request("/api/knowledge/entries");
    expect(res.status).toBe(200);
    expect(sqlSawAppFilter()).toBe(false);
  });

  it("rejects empty ?app= via zod min(1)", async () => {
    const res = await app.request("/api/knowledge/entries?app=");
    expect(res.status).toBe(400);
  });

  // SHAN-343: a DB/driver failure must not leak its raw message to callers.
  it("returns a generic 500 body (no raw driver text) when the query throws", async () => {
    const secret =
      "connection terminated: password authentication failed for user postgres";
    const rejecting: Record<string, unknown> = {};
    for (const m of ["from", "where", "orderBy", "limit", "offset"]) {
      rejecting[m] = vi.fn(() => rejecting);
    }
    // Build the rejection lazily inside then() so the handlers attach the
    // instant the route awaits — no floating unhandled rejection.
    Object.assign(rejecting, {
      then: (r: any, j: any) => Promise.reject(new Error(secret)).then(r, j),
    });
    mockSelect.mockReturnValue(rejecting);

    const res = await app.request("/api/knowledge/entries");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Internal Server Error");
    expect(JSON.stringify(body)).not.toContain("password");
  });
});

// SHAN-344: the /enrich handler must not leak raw err.message (Postgres/driver
// internals or Anthropic API error bodies) to callers — the same class of leak
// SHAN-343 closed on the list/notes endpoints.
describe("POST /api/knowledge/entries/:id/enrich — no raw error leak (SHAN-344)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";

  it("returns a generic 500 body (no raw driver text) when enrichment throws", async () => {
    const secret =
      "connection terminated: password authentication failed for user postgres";
    selectReturning([{ id: validId, word: "build", language: "en", createdBy: "user-1" }]);
    vi.mocked(enrichWord).mockRejectedValueOnce(new Error(secret));

    const res = await app.request(`/api/knowledge/entries/${validId}/enrich`, {
      method: "POST",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Enrichment failed");
    expect(JSON.stringify(body)).not.toContain("password");
  });

  it("maps LLM-provider exhaustion to a safe 502 without leaking provider internals", async () => {
    selectReturning([{ id: validId, word: "build", language: "en", createdBy: "user-1" }]);
    vi.mocked(enrichWord).mockRejectedValueOnce(
      new Error("All LLM providers failed. Anthropic: 401 invalid x-api-key; Groq: 429")
    );

    const res = await app.request(`/api/knowledge/entries/${validId}/enrich`, {
      method: "POST",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("x-api-key");
    expect(JSON.stringify(body)).not.toContain("Anthropic");
  });

  // SHAN-570: enrich rewrites the row, so it follows PUT's ownership rule.
  it("returns 403 on another user's entry without calling the LLM or writing", async () => {
    selectReturning([{ id: validId, word: "build", language: "en", createdBy: "user-2" }]);
    const res = await app.request(`/api/knowledge/entries/${validId}/enrich`, {
      method: "POST",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(403);
    expect(enrichWord).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("writes only the fields the enricher returned on a legacy unowned entry", async () => {
    selectReturning([
      { id: validId, word: "build", language: "en", createdBy: null, definition: "stale", labels: ["stale"] },
    ]);
    const setFn = vi.fn(() => ({ where: () => ({ returning: () => Promise.resolve([{ id: validId }]) }) }));
    mockUpdate.mockImplementation(() => ({ set: setFn }));
    vi.mocked(enrichWord).mockResolvedValueOnce({
      definition: "",
      pronunciation: "/bɪld/",
      partOfSpeech: "",
      exampleSentence: "",
      labels: [],
    });

    const res = await app.request(`/api/knowledge/entries/${validId}/enrich`, {
      method: "POST",
      headers: { "X-Test-User": "user-1" },
    });
    expect(res.status).toBe(200);
    const patch = setFn.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.pronunciation).toBe("/bɪld/");
    for (const key of ["definition", "partOfSpeech", "exampleSentence", "labels"]) {
      expect(patch).not.toHaveProperty(key);
    }
  });
});

// The module's CLAUDE.md states the auth contract is "Requires either a JWT
// or a PAT with the knowledge:write scope. Anonymous -> 401." POST /entries
// drifted from that until SHAN-312 — verified live against prod that an
// anonymous POST returned 201. These specs pin the gate down.
describe("POST /api/knowledge/entries — auth gate (SHAN-312)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";
  const body = JSON.stringify({
    word: "hello",
    language: "en",
    category: "vocabulary",
    definition: "a greeting",
    autoEnrich: false,
  });
  const jsonHeaders = { "Content-Type": "application/json" };

  it("returns 401 when unauthenticated", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: jsonHeaders,
      body,
    });
    expect(res.status).toBe(401);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("returns 403 when PAT lacks knowledge:write scope", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: {
        ...jsonHeaders,
        "X-Test-User": "user-1",
        "X-Test-Token": "pat-test",
        "X-Test-Scopes": "entries:write",
      },
      body,
    });
    expect(res.status).toBe(403);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("creates the entry and stamps createdBy with the JWT user", async () => {
    selectReturning([]); // duplicate check finds nothing
    const valuesFn = insertReturning({
      id: validId,
      word: "hello",
      language: "en",
      category: "vocabulary",
      createdBy: "user-1",
    });

    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body,
    });
    expect(res.status).toBe(201);
    const valuesArg = valuesFn.mock.calls[0]![0] as Record<string, unknown>;
    expect(valuesArg.createdBy).toBe("user-1");
  });

  it("creates the entry with a PAT carrying knowledge:write scope", async () => {
    selectReturning([]);
    insertReturning({
      id: validId,
      word: "ciao",
      language: "it",
      category: "vocabulary",
      createdBy: "user-1",
    });

    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: {
        ...jsonHeaders,
        "X-Test-User": "user-1",
        "X-Test-Token": "pat-test",
        "X-Test-Scopes": "knowledge:write",
      },
      body: JSON.stringify({ word: "ciao", language: "it", autoEnrich: false }),
    });
    expect(res.status).toBe(201);
  });

  it("still returns 409 on duplicate (auth + scope satisfied)", async () => {
    selectReturning([{ id: validId, word: "hello", language: "en", category: "vocabulary" }]);

    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: { ...jsonHeaders, "X-Test-User": "user-1" },
      body,
    });
    expect(res.status).toBe(409);
    expect(mockInsert).not.toHaveBeenCalled();
  });
});

// SHAN-396: createWordSchema/updateWordSchema had no length bounds, so an
// oversized field slipped past zod and hit the vocabWords varchar/text columns,
// tripping a Postgres "value too long" 500 (or storing a multi-MB blob for the
// unbounded text/jsonb columns). Bounds now reject oversized payloads with 400.
describe("POST /api/knowledge/entries — payload length bounds (SHAN-396)", () => {
  const jsonHeaders = { "Content-Type": "application/json" };
  const authHeaders = { ...jsonHeaders, "X-Test-User": "user-1" };

  it("rejects a word longer than the varchar(255) column with 400", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "x".repeat(256), language: "en", autoEnrich: false }),
    });
    expect(res.status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("rejects a language longer than the varchar(50) column with 400", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello", language: "e".repeat(51), autoEnrich: false }),
    });
    expect(res.status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("rejects an over-cap definition with 400", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        word: "hello",
        language: "en",
        definition: "d".repeat(20001),
        autoEnrich: false,
      }),
    });
    expect(res.status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("rejects more than 50 labels with 400", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        word: "hello",
        language: "en",
        labels: Array.from({ length: 51 }, (_, i) => `label-${i}`),
        autoEnrich: false,
      }),
    });
    expect(res.status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("accepts a payload at the boundary (word 255, 50 labels)", async () => {
    selectReturning([]); // duplicate check finds nothing
    insertReturning({ id: "11111111-1111-1111-1111-111111111111", word: "boundary" });

    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        word: "x".repeat(255),
        language: "e".repeat(50),
        labels: Array.from({ length: 50 }, (_, i) => `label-${i}`),
        autoEnrich: false,
      }),
    });
    expect(res.status).toBe(201);
  });
});

describe("PUT /api/knowledge/entries/:id — payload length bounds (SHAN-396)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";
  const jsonHeaders = { "Content-Type": "application/json" };
  const authHeaders = { ...jsonHeaders, "X-Test-User": "user-1" };

  it("rejects an over-cap definition with 400 before touching the DB", async () => {
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ definition: "d".repeat(20001) }),
    });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("rejects more than 50 memorizationLocations with 400", async () => {
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        memorizationLocations: Array.from({ length: 51 }, (_, i) => `loc-${i}`),
      }),
    });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

// SHAN-415: the GET /entries filter params (search/label/language/category) were
// unbounded z.string(). `search` fans out into ~7 ILIKE %pattern% scans and
// `label` into a jsonb containment check, so a multi-MB value was an
// economic-DoS surface on this public endpoint. Bounds now reject oversized
// filters with 400 before any query runs; realistic filters still pass.
// SHAN-433: createWordSchema/updateWordSchema used bare .min(1), so a
// whitespace-only value ("   ", length 3) slipped past and persisted as blank
// padding — and worse, a whitespace-only `word` would be sent to the LLM
// enricher. Trim-before-min now rejects those with 400; optional text is
// trimmed and empty-after-trim collapses to "not provided".
describe("POST /api/knowledge/entries — whitespace-only hardening (SHAN-433)", () => {
  const jsonHeaders = { "Content-Type": "application/json" };
  const authHeaders = { ...jsonHeaders, "X-Test-User": "user-1" };

  it("rejects a whitespace-only word with 400 before any DB/LLM work", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "   ", language: "en", autoEnrich: false }),
    });
    expect(res.status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
    expect(enrichWord).not.toHaveBeenCalled();
  });

  it("rejects a whitespace-only language with 400", async () => {
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello", language: "  ", autoEnrich: false }),
    });
    expect(res.status).toBe(400);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("trims incidental padding off word/language before insert", async () => {
    selectReturning([]); // no duplicate
    const valuesFn = insertReturning({ id: "11111111-1111-1111-1111-111111111111" });

    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "  hello  ", language: "  en  ", autoEnrich: false }),
    });
    expect(res.status).toBe(201);
    const values = valuesFn.mock.calls[0]![0] as Record<string, unknown>;
    expect(values.word).toBe("hello");
    expect(values.language).toBe("en");
  });

  it("collapses a whitespace-only optional field so it stores null", async () => {
    selectReturning([]);
    const valuesFn = insertReturning({ id: "11111111-1111-1111-1111-111111111111" });

    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        word: "hello",
        language: "en",
        definition: "   ",
        pronunciation: "  həˈləʊ  ",
        autoEnrich: false,
      }),
    });
    expect(res.status).toBe(201);
    const values = valuesFn.mock.calls[0]![0] as Record<string, unknown>;
    expect(values.definition).toBeNull();
    expect(values.pronunciation).toBe("həˈləʊ");
  });

  it("drops whitespace-only labels", async () => {
    selectReturning([]);
    const valuesFn = insertReturning({ id: "11111111-1111-1111-1111-111111111111" });

    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        word: "hello",
        language: "en",
        labels: [" greeting ", "   ", "common"],
        autoEnrich: false,
      }),
    });
    expect(res.status).toBe(201);
    const values = valuesFn.mock.calls[0]![0] as Record<string, unknown>;
    expect(values.labels).toEqual(["greeting", "common"]);
  });
});

describe("PUT /api/knowledge/entries/:id — whitespace-only hardening (SHAN-433)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";
  const jsonHeaders = { "Content-Type": "application/json" };
  const authHeaders = { ...jsonHeaders, "X-Test-User": "user-1" };

  it("rejects a whitespace-only word with 400 before touching the DB", async () => {
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ word: "   " }),
    });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("skips an empty-after-trim optional field instead of clearing it", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const setFn = vi.fn(() => ({
      where: () => ({ returning: () => Promise.resolve([{ id: validId }]) }),
    }));
    mockUpdate.mockImplementation(() => ({ set: setFn }));

    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ definition: "   " }),
    });
    expect(res.status).toBe(200);
    const patch = setFn.mock.calls[0]![0] as Record<string, unknown>;
    // undefined -> Drizzle omits it from the SET clause (no accidental clear).
    expect(patch.definition).toBeUndefined();
  });

  it("clears an optional field sent as an explicit null (SHAN-693)", async () => {
    selectReturning([{ createdBy: "user-1" }]);
    const setFn = vi.fn(() => ({
      where: () => ({ returning: () => Promise.resolve([{ id: validId }]) }),
    }));
    mockUpdate.mockImplementation(() => ({ set: setFn }));

    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ definition: null, exampleSentence: null }),
    });
    expect(res.status).toBe(200);
    const patch = setFn.mock.calls[0]![0] as Record<string, unknown>;
    expect(patch).toHaveProperty("definition", null);
    expect(patch).toHaveProperty("exampleSentence", null);
    expect(patch).not.toHaveProperty("pronunciation");
  });

  it("still rejects a null word, which is required on the row", async () => {
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ word: null }),
    });
    expect(res.status).toBe(400);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe("GET /api/knowledge/entries — filter param length bounds (SHAN-415)", () => {
  function selectChain(rows: unknown[]) {
    const c: Record<string, unknown> = {};
    const t = Promise.resolve(rows);
    for (const m of ["from", "where", "orderBy", "limit", "offset"]) {
      c[m] = vi.fn(() => c);
    }
    Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
    return c;
  }

  it("rejects an over-cap search (256 chars) with 400 before querying", async () => {
    const res = await app.request(`/api/knowledge/entries?search=${"a".repeat(256)}`);
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("rejects an over-cap label (101 chars) with 400", async () => {
    const res = await app.request(`/api/knowledge/entries?label=${"b".repeat(101)}`);
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("rejects an over-cap language (101 chars) with 400", async () => {
    const res = await app.request(`/api/knowledge/entries?language=${"c".repeat(101)}`);
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("rejects an over-cap category (101 chars) with 400", async () => {
    const res = await app.request(`/api/knowledge/entries?category=${"d".repeat(101)}`);
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("accepts filters at the boundary (search 255, label/language/category 100)", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([{ id: "u1", word: "build" }]))
      .mockReturnValueOnce(selectChain([{ count: 1 }]));

    const qs = new URLSearchParams({
      search: "a".repeat(255),
      label: "b".repeat(100),
      language: "c".repeat(100),
      category: "d".repeat(100),
    });
    const res = await app.request(`/api/knowledge/entries?${qs.toString()}`);
    expect(res.status).toBe(200);
  });
});

// SHAN-485: browse by the memorization locations recorded under SHAN-339, plus
// the distinct-locations list the filter dropdown is built from.
describe("GET /api/knowledge/entries — memorization location filter (SHAN-485)", () => {
  function selectChain(rows: unknown[]) {
    const c: Record<string, unknown> = {};
    const t = Promise.resolve(rows);
    for (const m of ["from", "where", "orderBy", "limit", "offset"]) {
      c[m] = vi.fn(() => c);
    }
    Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
    return c;
  }

  function sqlSawLocationFilter(): boolean {
    return mockSql.mock.calls.some(([strings]) => {
      const raw = Array.isArray((strings as TemplateStringsArray)?.raw)
        ? (strings as TemplateStringsArray).raw.join("?")
        : String(strings);
      return /jsonb_array_elements_text/.test(raw) && /lower\(loc\)/.test(raw);
    });
  }

  it("emits the location membership filter when ?location=<value> is provided", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([{ id: "u1", word: "build" }]))
      .mockReturnValueOnce(selectChain([{ count: 1 }]));

    const res = await app.request("/api/knowledge/entries?location=Kitchen");
    expect(res.status).toBe(200);
    expect(sqlSawLocationFilter()).toBe(true);
  });

  it("does NOT emit the location filter when ?location is omitted", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ count: 0 }]));

    const res = await app.request("/api/knowledge/entries");
    expect(res.status).toBe(200);
    expect(sqlSawLocationFilter()).toBe(false);
  });

  it("rejects an empty ?location= via zod min(1)", async () => {
    const res = await app.request("/api/knowledge/entries?location=");
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("rejects an over-cap ?location= (121 chars) with 400 before querying", async () => {
    const res = await app.request(`/api/knowledge/entries?location=${"e".repeat(121)}`);
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("accepts a location at the 120-char boundary", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([{ id: "u1", word: "build" }]))
      .mockReturnValueOnce(selectChain([{ count: 1 }]));

    const res = await app.request(`/api/knowledge/entries?location=${"e".repeat(120)}`);
    expect(res.status).toBe(200);
  });
});

// SHAN-555: the inverse filter — cards not yet memorized at a location.
describe("GET /api/knowledge/entries — excludeLocation filter (SHAN-555)", () => {
  function selectChain(rows: unknown[]) {
    const c: Record<string, unknown> = {};
    const t = Promise.resolve(rows);
    for (const m of ["from", "where", "orderBy", "limit", "offset"]) {
      c[m] = vi.fn(() => c);
    }
    Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
    return c;
  }

  function sqlFragments(): string[] {
    return mockSql.mock.calls.map(([strings]) =>
      Array.isArray((strings as TemplateStringsArray)?.raw)
        ? (strings as TemplateStringsArray).raw.join("?")
        : String(strings)
    );
  }

  const sawNotExists = () =>
    sqlFragments().some((s) => /NOT EXISTS/.test(s) && /lower\(loc\)/.test(s));

  it("emits a NOT EXISTS membership filter bound to the excluded location", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([{ id: "u1", word: "build" }]))
      .mockReturnValueOnce(selectChain([{ count: 1 }]));

    const res = await app.request("/api/knowledge/entries?excludeLocation=Kitchen");
    expect(res.status).toBe(200);
    expect(sawNotExists()).toBe(true);
    const call = mockSql.mock.calls.find(([s]) =>
      /NOT EXISTS/.test(((s as TemplateStringsArray).raw ?? []).join("?"))
    );
    expect(call).toContain("Kitchen");
  });

  it("does NOT emit the exclusion when only ?location is given", async () => {
    mockSelect
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ count: 0 }]));

    const res = await app.request("/api/knowledge/entries?location=Kitchen");
    expect(res.status).toBe(200);
    expect(sawNotExists()).toBe(false);
  });

  it("rejects an empty ?excludeLocation= via zod min(1)", async () => {
    const res = await app.request("/api/knowledge/entries?excludeLocation=");
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("rejects an over-cap ?excludeLocation= (121 chars) with 400 before querying", async () => {
    const res = await app.request(`/api/knowledge/entries?excludeLocation=${"e".repeat(121)}`);
    expect(res.status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });
});

describe("GET /api/knowledge/locations (SHAN-485)", () => {
  it("returns the distinct location names from the jsonb column", async () => {
    mockExecute.mockResolvedValueOnce({
      rows: [{ location: "Cafe Grumpy" }, { location: "Kitchen" }],
    });

    const res = await app.request("/api/knowledge/locations");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ locations: ["Cafe Grumpy", "Kitchen"] });
  });

  it("returns an empty list when no card has any location", async () => {
    mockExecute.mockResolvedValueOnce({ rows: [] });

    const res = await app.request("/api/knowledge/locations");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ locations: [] });
  });
});

// SHAN-566: edit, delete and bulk-delete ran requireAuth only, so a PAT minted
// for reactions or comments could rewrite or wipe its owner's cards. They now
// need knowledge:write like every other knowledge write; JWTs still bypass.
describe("knowledge entry edit/delete scope gate (SHAN-566)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";
  const patHeaders = (scopes: string) => ({
    "Content-Type": "application/json",
    "X-Test-User": "user-1",
    "X-Test-Token": "pat-test",
    "X-Test-Scopes": scopes,
  });

  const cases = [
    { name: "PUT /entries/:id", path: `/api/knowledge/entries/${validId}`, method: "PUT", body: JSON.stringify({ definition: "edited" }) },
    { name: "DELETE /entries/:id", path: `/api/knowledge/entries/${validId}`, method: "DELETE", body: undefined },
    { name: "POST /entries/bulk-delete", path: "/api/knowledge/entries/bulk-delete", method: "POST", body: JSON.stringify({ ids: [validId] }) },
  ];

  for (const { name, path, method, body } of cases) {
    it(`${name} returns 403 for a PAT without knowledge:write and touches nothing`, async () => {
      selectReturning([{ id: validId, createdBy: "user-1" }]);
      const res = await app.request(path, { method, headers: patHeaders("reactions:write,comments:write"), body });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Token missing required scope: knowledge:write" });
      expect(mockSelect).not.toHaveBeenCalled();
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it(`${name} succeeds for a PAT carrying knowledge:write`, async () => {
      selectReturning([{ id: validId, createdBy: "user-1" }]);
      updateReturning([{ id: validId, definition: "edited" }]);
      deleteReturning([{ id: validId }]);
      const res = await app.request(path, { method, headers: patHeaders("knowledge:write"), body });
      expect(res.status).toBe(200);
    });
  }
});

// SHAN-741: POST answers 409 for a (word, language, category) that exists, so
// a PUT must not be able to rename a card into one.
describe("PUT /api/knowledge/entries/:id — rename into an existing key (SHAN-741)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";
  const authHeaders = { "Content-Type": "application/json", "X-Test-User": "user-1" };
  const current = { createdBy: "user-1", word: "Mutexes", language: "english", category: "coding" };

  function selectSeq(...rowsList: unknown[][]) {
    const wheres: unknown[] = [];
    for (const rows of rowsList) {
      mockSelect.mockImplementationOnce(() => ({
        from: () => ({
          where: (w: unknown) => {
            wheres.push(w);
            return Promise.resolve(rows);
          },
        }),
      }));
    }
    return wheres;
  }

  it("returns 409 with the existing card and writes nothing", async () => {
    const other = { id: "22222222-2222-2222-2222-222222222222", word: "Mutex", language: "english", category: "coding" };
    const wheres = selectSeq([current], [other]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ word: "Mutex" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: '"Mutex" already exists in coding/english', existingEntry: other });
    expect(mockUpdate).not.toHaveBeenCalled();
    // The clash query looks for the merged key on any row but this one.
    expect(JSON.stringify(wheres[1])).toContain('"ne":{"c":"vocabWords.id","v":"11111111-1111-1111-1111-111111111111"}');
    expect(JSON.stringify(wheres[1])).toContain('"v":"coding"');
  });

  it("checks a category move against the target category", async () => {
    const wheres = selectSeq([current], []);
    updateReturning([{ id: validId }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ category: "general" }),
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(wheres[1])).toContain('"v":"general"');
    expect(JSON.stringify(wheres[1])).toContain('"v":"Mutexes"');
  });

  it("does not look for a clash when the key is unchanged", async () => {
    selectSeq([current]);
    updateReturning([{ id: validId }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ word: "Mutexes", definition: "edited" }),
    });
    expect(res.status).toBe(200);
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });
});

// SHAN-753: vocab_words has no unique key behind POST's 409, and the check and
// the insert straddle the AI enrichment, so two overlapping creates of one card
// both read "no duplicate". The check that counts runs again under an advisory
// lock keyed on (language, word), beside the insert.
describe("POST /api/knowledge/entries — overlapping creates (SHAN-753)", () => {
  const authHeaders = { "Content-Type": "application/json", "X-Test-User": "user-1" };
  const winner = { id: "22222222-2222-2222-2222-222222222222", word: "hello", language: "en", category: "vocabulary" };

  function selectSeq(...rowsList: unknown[][]) {
    for (const rows of rowsList) {
      mockSelect.mockImplementationOnce(() => ({
        from: () => ({ where: () => Promise.resolve(rows) }),
      }));
    }
  }

  function lockKeys() {
    return mockSql.mock.calls
      .filter(([strings]) => String((strings as TemplateStringsArray).raw?.join("?")).includes("pg_advisory_xact_lock"))
      .map(([, key]) => key);
  }

  it("answers 409 with the card that committed first and writes nothing", async () => {
    selectSeq([], [winner]);
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello", language: "en", autoEnrich: false }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: '"hello" already exists in vocabulary/en',
      existingEntry: winner,
    });
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("re-checks and inserts inside the key lock", async () => {
    selectSeq([], []);
    insertReturning({ id: winner.id });
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello", language: "en", autoEnrich: false }),
    });
    expect(res.status).toBe(201);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expect(lockKeys()).toEqual(['vocab-words:["en","hello"]']);
    expect(mockSelect).toHaveBeenCalledTimes(2);
  });

  it("enriches before taking the lock, never while holding it", async () => {
    selectSeq([], []);
    insertReturning({ id: winner.id });
    let lockedDuringEnrich: boolean | null = null;
    vi.mocked(enrichWord).mockImplementationOnce(async () => {
      lockedDuringEnrich = mockTransaction.mock.calls.length > 0;
      return {};
    });
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello", language: "en", category: "vocabulary" }),
    });
    expect(res.status).toBe(201);
    expect(lockedDuringEnrich).toBe(false);
  });

  it("does not enrich or lock when the cheap pre-check already finds the card", async () => {
    selectSeq([winner]);
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello", language: "en", category: "vocabulary" }),
    });
    expect(res.status).toBe(409);
    expect(enrichWord).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("a rename checks and writes under the target key's lock", async () => {
    selectSeq([{ createdBy: "user-1", word: "helo", language: "en", category: "vocabulary" }], []);
    updateReturning([{ id: winner.id }]);
    const res = await app.request(`/api/knowledge/entries/${winner.id}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello" }),
    });
    expect(res.status).toBe(200);
    expect(lockKeys()).toEqual(['vocab-words:["en","hello"]']);
  });

  it("a rename with a location delta stays in the one lock transaction", async () => {
    const forFn = vi.fn(() => Promise.resolve([{ locations: ["Gym"] }]));
    const setFn = vi.fn(() => ({
      where: () => ({ returning: () => Promise.resolve([{ id: winner.id }]) }),
    }));
    selectSeq([{ createdBy: "user-1", word: "helo", language: "en", category: "vocabulary" }]);
    const tx = {
      execute: mockExecute,
      select: vi
        .fn()
        .mockImplementationOnce(() => ({ from: () => ({ where: () => Promise.resolve([]) }) }))
        .mockImplementationOnce(() => ({ from: () => ({ where: () => ({ for: forFn }) }) })),
      update: () => ({ set: setFn }),
    };
    mockTransaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));
    const res = await app.request(`/api/knowledge/entries/${winner.id}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ word: "hello", addMemorizationLocations: ["PMG"] }),
    });
    expect(res.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(forFn).toHaveBeenCalledWith("update");
    expect((setFn.mock.calls[0] as unknown[])[0]).toMatchObject({ word: "hello", memorizationLocations: ["Gym", "PMG"] });
  });
});

// Owner request: an iPhone capitalizes the Category field, and a card saved as
// "Dance" dropped out of the Dance filter and put a second Dance pill beside
// the first. Categories are stored lowercase and read in any casing
// (category.ts); tests/modules/knowledge/category.test.ts pins the real SQL.
describe("categories: stored lowercase, read in any casing (owner request)", () => {
  const validId = "11111111-1111-1111-1111-111111111111";
  const authHeaders = { "Content-Type": "application/json", "X-Test-User": "user-1" };
  /** categoryKey() under the mocked sql: lower(trim(category)). */
  const lowerCategory = { __sql: "lower(trim(?))" };

  /** Each select answers with the next rows; returns the where clause each one was given. */
  function selectSeq(...rowsList: unknown[][]) {
    const wheres: unknown[] = [];
    for (const rows of rowsList) {
      mockSelect.mockImplementationOnce(() => ({
        from: () => ({
          where: (w: unknown) => {
            wheres.push(w);
            return Promise.resolve(rows);
          },
        }),
      }));
    }
    return wheres;
  }

  /** GET /entries' page and count selects, recording both where clauses. */
  function listReturns(rows: unknown[]) {
    const wheres: unknown[] = [];
    const chain = (result: unknown[]) => {
      const c: Record<string, unknown> = {};
      for (const m of ["from", "orderBy", "limit", "offset"]) c[m] = vi.fn(() => c);
      c.where = vi.fn((w: unknown) => {
        wheres.push(w);
        return c;
      });
      Object.assign(c, { then: (r: any, j: any) => Promise.resolve(result).then(r, j) });
      return c;
    };
    mockSelect.mockReturnValueOnce(chain(rows)).mockReturnValueOnce(chain([{ count: rows.length }]));
    return wheres;
  }

  it('POST /entries stores " Dance " as "dance" and looks for a duplicate under that name', async () => {
    const wheres = selectSeq([], []);
    const valuesFn = insertReturning({ id: validId, category: "dance" });
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "Pretzel", language: "n/a", category: " Dance ", autoEnrich: false }),
    });
    expect(res.status).toBe(201);
    expect((valuesFn.mock.calls[0]![0] as Record<string, unknown>).category).toBe("dance");
    // The cheap check and the one under the key lock.
    expect(wheres).toHaveLength(2);
    for (const w of wheres) expect(JSON.stringify(w)).toContain('"v":"dance"');
  });

  it('POST /entries answers 409 for "Dance" when the card is already filed under "dance"', async () => {
    const wheres = selectSeq([{ id: validId, word: "Pretzel", language: "n/a", category: "dance" }]);
    const res = await app.request("/api/knowledge/entries", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ word: "Pretzel", language: "n/a", category: "Dance", autoEnrich: false }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('"Pretzel" already exists in dance/n/a');
    expect(JSON.stringify(wheres[0])).toContain('"v":"dance"');
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('PUT /entries/:id stores "Dance" as "dance", checking the key it moves to', async () => {
    const wheres = selectSeq([{ createdBy: "user-1", word: "Pretzel", language: "n/a", category: "general" }], []);
    const setFn = vi.fn(() => ({
      where: () => ({ returning: () => Promise.resolve([{ id: validId, category: "dance" }]) }),
    }));
    mockUpdate.mockImplementation(() => ({ set: setFn }));
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ category: "Dance" }),
    });
    expect(res.status).toBe(200);
    expect((setFn.mock.calls[0] as unknown[])[0]).toMatchObject({ category: "dance" });
    expect(JSON.stringify(wheres[1])).toContain('"v":"dance"');
  });

  it("PUT /entries/:id with only another casing of the stored category moves no key", async () => {
    selectSeq([{ createdBy: "user-1", word: "Pretzel", language: "n/a", category: "dance" }]);
    updateReturning([{ id: validId, category: "dance" }]);
    const res = await app.request(`/api/knowledge/entries/${validId}`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ category: " DANCE " }),
    });
    expect(res.status).toBe(200);
    // No clash lookup and no key lock: "dance" is where the card already is.
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("GET /entries?category= filters the same way for Dance, dance and DANCE", async () => {
    const { inArray } = await import("drizzle-orm");
    for (const param of ["Dance", "dance", " DANCE "]) {
      vi.mocked(inArray).mockClear();
      const wheres = listReturns([{ id: validId, category: "dance" }]);
      const res = await app.request(`/api/knowledge/entries?category=${encodeURIComponent(param)}`);
      expect(res.status).toBe(200);
      expect(inArray).toHaveBeenCalledWith(lowerCategory, ["dance"]);
      // The page and its total narrow alike.
      expect(wheres).toHaveLength(2);
      for (const w of wheres) expect(JSON.stringify(w)).toContain('"vs":["dance"]');
    }
  });

  it("GET /categories lists each category once, lowercase", async () => {
    const orderBy = vi.fn(() => Promise.resolve([{ category: "coding" }, { category: "dance" }]));
    mockSelectDistinct.mockImplementation(() => ({ from: () => ({ orderBy }) }));
    const res = await app.request("/api/knowledge/categories");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ categories: ["coding", "dance"] });
    // Distinct over lower(trim(category)), so a stored "Dance" and "dance" are one.
    expect(mockSelectDistinct).toHaveBeenCalledWith({ category: lowerCategory });
    expect(orderBy).toHaveBeenCalledWith(lowerCategory);
  });
});
