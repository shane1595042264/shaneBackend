import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { __resetRateLimitBuckets } from "@/modules/shared/rate-limit";

const { mockSelect, mockTransaction, mockUpsertLocation, mockJudge } = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockTransaction: vi.fn(),
  mockUpsertLocation: vi.fn(),
  mockJudge: vi.fn(),
}));

// The owner gate has its own suite: tests/modules/auth/site-owner.test.ts.
vi.mock("@/modules/auth/site-owner", () => ({
  requireSiteOwner: async (_c: any, next: any) => { await next(); },
}));

vi.mock("@/modules/knowledge/classifier", () => ({ classifyNote: vi.fn() }));
vi.mock("@/modules/knowledge/bilibili", () => ({ postToBilibili: vi.fn() }));
vi.mock("@/modules/vocabulary/ai-enricher", () => ({ enrichWord: vi.fn() }));
vi.mock("@/modules/practice/locations-repo", () => ({ upsertLocation: mockUpsertLocation }));

// Only the judge is mocked; buildHints is the real one, so the hint a miss
// returns is the hint a learner would actually see.
vi.mock("@/modules/knowledge/recite", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/modules/knowledge/recite")>();
  return { ...real, judgeRecital: mockJudge };
});

vi.mock("@/db/client", () => ({
  db: { select: mockSelect, transaction: mockTransaction },
}));

// Every column the deck's search reaches (entry-filters.ts) is named, so the
// assertions below can tell which column each ILIKE ran over.
vi.mock("@/db/schema", () => ({
  vocabWords: {
    id: "vocabWords.id",
    word: "vocabWords.word",
    category: "vocabWords.category",
    createdBy: "vocabWords.createdBy",
    definition: "vocabWords.definition",
    exampleSentence: "vocabWords.exampleSentence",
    pronunciation: "vocabWords.pronunciation",
    partOfSpeech: "vocabWords.partOfSpeech",
    language: "vocabWords.language",
    labels: "vocabWords.labels",
    memorizationLocations: "vocabWords.memorizationLocations",
  },
  vocabConnections: {},
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((c: unknown, v: unknown) => ({ eq: { c, v } })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  or: vi.fn((...args: unknown[]) => ({ or: args })),
  isNull: vi.fn((c: unknown) => ({ isNull: c })),
  desc: vi.fn(),
  ilike: vi.fn((c: unknown, pattern: unknown) => ({ ilike: { c, pattern } })),
  inArray: vi.fn((c: unknown, vs: unknown[]) => ({ inArray: { c, vs } })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ sql: strings.raw.join("?"), values })),
}));

vi.mock("@/modules/auth/middleware", () => ({
  optionalAuth: async (_c: any, next: any) => next(),
  requireAuth: async (c: any, next: any) => {
    const u = c.req.header("X-Test-User");
    if (!u) return c.json({ error: "auth" }, 401);
    c.set("userId", u);
    const token = c.req.header("X-Test-Token");
    const scopes = c.req.header("X-Test-Scopes");
    c.set("tokenScopes", token ? (scopes ? scopes.split(",") : []) : null);
    c.set("tokenId", token ?? null);
    await next();
  },
  requireScope: (scope: string) => async (c: any, next: any) => {
    const scopes = c.get("tokenScopes") as string[] | null;
    if (scopes !== null && !scopes.includes(scope)) return c.json({ error: `missing ${scope}` }, 403);
    await next();
  },
}));

import { knowledgeRoutes } from "@/modules/knowledge/routes";

const app = new Hono().route("/api/knowledge", knowledgeRoutes);
const ME = "11111111-1111-1111-1111-111111111111";
const CARD_ID = "22222222-2222-2222-2222-222222222222";
const DECK = "/api/knowledge/recite/deck";
const DMESG =
  "A command on Unix-like operating systems that prints or controls the kernel ring buffer, standing for 'display message' or 'driver message'.";

const card = (over: Record<string, unknown> = {}) => ({
  id: CARD_ID,
  word: "dmesg",
  category: "coding",
  definition: DMESG,
  exampleSentence: "dmesg | grep -i error",
  labels: ["linux"],
  memorizationLocations: ["pmg"],
  createdBy: ME,
  ...over,
});

const danceCard = (over: Record<string, unknown> = {}) =>
  card({
    word: "Pretzel (breaking)",
    category: "dance",
    definition: "https://www.youtube.com/watch?v=U6TegTeV8kg How to: thread one leg through the other, then step out.",
    exampleSentence: null,
    labels: ["breakdancing", "footwork"],
    ...over,
  });

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitBuckets();
  mockUpsertLocation.mockImplementation(async (_u: string, name: string) => ({
    id: "loc-1",
    name: name.trim().toLowerCase() === "mirra" ? "Mirra" : name.trim(),
  }));
});

function post(path: string, body: unknown, headers: Record<string, string> = { "X-Test-User": ME }) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** The card the route reads by id (one select, awaited after .where()). */
function cardIs(row: unknown) {
  mockSelect.mockImplementationOnce(() => ({ from: () => ({ where: () => Promise.resolve(row ? [row] : []) }) }));
}

/**
 * The transaction that records a place: the row read under the lock holds
 * `held`, and the UPDATE returns the card holding `after`.
 */
function lockedRow(held: unknown, after: unknown, row: (over: Record<string, unknown>) => unknown = danceCard) {
  const forUpdate = vi.fn(() => Promise.resolve([{ locations: held }]));
  const set = vi.fn(() => ({
    where: () => ({ returning: () => Promise.resolve([row({ memorizationLocations: after })]) }),
  }));
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      select: () => ({ from: () => ({ where: () => ({ for: forUpdate }) }) }),
      update: () => ({ set }),
    })
  );
  return { forUpdate, set };
}

type Fragment = { sql: string; values: unknown[] };

/** Every sql`` fragment inside a mocked where clause, however deeply and()/or() nest it. */
function fragments(node: unknown, out: Fragment[] = []): Fragment[] {
  if (Array.isArray(node)) {
    for (const child of node) fragments(child, out);
  } else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (typeof o.sql === "string") out.push(o as unknown as Fragment);
    for (const child of Object.values(o)) fragments(child, out);
  }
  return out;
}

/** The or() groups inside a mocked where clause. */
function orGroups(node: unknown, out: unknown[][] = []): unknown[][] {
  if (Array.isArray(node)) {
    for (const child of node) orGroups(child, out);
  } else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (Array.isArray(o.or)) out.push(o.or);
    for (const child of Object.values(o)) orGroups(child, out);
  }
  return out;
}

// The case-insensitive membership test entry-filters.ts shares with GET /entries.
const membership = (f: Fragment, place: string) =>
  f.sql.includes("jsonb_array_elements_text(coalesce(") &&
  f.sql.includes("lower(loc) = lower(") &&
  f.values.includes(place);
const heldAt = (where: unknown, place: string) =>
  fragments(where).some((f) => f.sql.trimStart().startsWith("EXISTS") && membership(f, place));
const notHeldAt = (where: unknown, place: string) =>
  fragments(where).some((f) => f.sql.trimStart().startsWith("NOT EXISTS") && membership(f, place));

/** categoryKey() under the mocked sql: the category trimmed and lowercased. */
const LOWER_CATEGORY = { sql: "lower(trim(?))", values: ["vocabWords.category"] };

/** Whether the where clause lets in a card with a definition OR a dance category. */
const recitableIn = (where: unknown) =>
  orGroups(where).some((group) => {
    const parts = fragments(group);
    return (
      parts.some((f) => f.sql.includes("coalesce(trim(") && f.values.includes("vocabWords.definition")) &&
      parts.some((f) => f.sql.includes("lower(trim(") && f.values.includes("vocabWords.category") && f.values.includes("dance"))
    );
  });

describe("POST /api/knowledge/recite/deck", () => {
  /**
   * One Promise.all, three selects in this order: the cards dealt, the
   * per-category counts, and how many cards the filters match at any place.
   * Returns the where clause each one was given.
   */
  function deckReturns(cards: unknown[], categories: unknown[] = [], matched = cards.length) {
    const where: { cards?: unknown; counts?: unknown; matched?: unknown; groupBy?: unknown } = {};
    mockSelect
      .mockImplementationOnce(() => ({
        from: () => ({
          where: (w: unknown) => {
            where.cards = w;
            return { orderBy: () => ({ limit: () => Promise.resolve(cards) }) };
          },
        }),
      }))
      .mockImplementationOnce(() => ({
        from: () => ({
          where: (w: unknown) => {
            where.counts = w;
            return {
              groupBy: (g: unknown) => {
                where.groupBy = g;
                return { orderBy: () => Promise.resolve(categories) };
              },
            };
          },
        }),
      }))
      .mockImplementationOnce(() => ({
        from: () => ({
          where: (w: unknown) => {
            where.matched = w;
            return Promise.resolve([{ matched }]);
          },
        }),
      }));
    return where;
  }

  it("401s anonymous callers", async () => {
    const res = await post(DECK, { location: "Mirra" }, {});
    expect(res.status).toBe(401);
  });

  it("403s a PAT without knowledge:write", async () => {
    const res = await post(
      DECK,
      { location: "Mirra" },
      { "X-Test-User": ME, "X-Test-Token": "t", "X-Test-Scopes": "comments:write" }
    );
    expect(res.status).toBe(403);
  });

  it("400s a blank location and unknown keys", async () => {
    expect((await post(DECK, { location: "   " })).status).toBe(400);
    expect((await post(DECK, { location: "x", shuffle: true })).status).toBe(400);
  });

  it("saves the location and returns the deck under its canonical name", async () => {
    deckReturns([card()], [{ category: "coding", total: 27, remaining: 12 }]);
    const res = await post(DECK, { location: "  MIRRA " });
    expect(res.status).toBe(200);
    expect(mockUpsertLocation).toHaveBeenCalledWith(ME, "MIRRA");
    const body = await res.json();
    expect(body.location).toEqual({ id: "loc-1", name: "Mirra" });
    expect(body.total).toBe(1);
    expect(body.cards[0].id).toBe(CARD_ID);
    expect(body.categories).toEqual([{ category: "coding", total: 27, remaining: 12 }]);
  });

  it("filters by category and excludes cards memorized at the place, case-insensitively", async () => {
    deckReturns([], []);
    const { inArray, sql } = await import("drizzle-orm");
    await post(DECK, { location: "Mirra", categories: ["coding"] });
    expect(inArray).toHaveBeenCalledWith(LOWER_CATEGORY, ["coding"]);
    const notExists = vi.mocked(sql).mock.results.find((r) => String((r.value as { sql: string }).sql).includes("NOT EXISTS"));
    expect(notExists).toBeDefined();
    expect((notExists!.value as { sql: string }).sql).toContain("lower(loc) = lower(");
    expect((notExists!.value as { values: unknown[] }).values).toContain("Mirra");
  });

  // Owner request: "Recite these" on /knowledge deals exactly the cards on
  // screen, so the deck narrows with GET /entries' own filters.
  it("narrows by search the way GET /entries?search= does, labels included", async () => {
    const where = deckReturns([]);
    const { ilike } = await import("drizzle-orm");
    expect((await post(DECK, { location: "Mirra", search: " combo " })).status).toBe(200);
    for (const column of ["word", "definition", "exampleSentence", "pronunciation", "partOfSpeech", "language"]) {
      expect(ilike).toHaveBeenCalledWith(`vocabWords.${column}`, "%combo%");
    }
    const labelsMatch = (w: unknown) =>
      fragments(w).some(
        (f) => f.sql.includes("jsonb_array_elements_text(?) AS lbl WHERE lbl ILIKE ?") && f.values.includes("%combo%")
      );
    expect(labelsMatch(where.cards)).toBe(true);
    expect(labelsMatch(where.matched)).toBe(true);
    // The per-category counts always cover all of your cards.
    expect(JSON.stringify(where.counts)).not.toContain("combo");
  });

  it("treats a blank search as no search", async () => {
    deckReturns([]);
    const { ilike } = await import("drizzle-orm");
    expect((await post(DECK, { location: "Mirra", search: "   " })).status).toBe(200);
    expect(ilike).not.toHaveBeenCalled();
  });

  it("keeps only the cards memorized at memorizedAt", async () => {
    const where = deckReturns([]);
    expect((await post(DECK, { location: "Concord Home", memorizedAt: " pmg " })).status).toBe(200);
    expect(heldAt(where.cards, "pmg")).toBe(true);
    expect(heldAt(where.matched, "pmg")).toBe(true);
  });

  it("leaves out cards memorized at the place, under its saved name, unless includeMemorized is set", async () => {
    let where = deckReturns([]);
    await post(DECK, { location: "MIRRA" });
    expect(notHeldAt(where.cards, "Mirra")).toBe(true);
    // matched counts the filter's cards wherever they are memorized.
    expect(notHeldAt(where.matched, "Mirra")).toBe(false);

    where = deckReturns([]);
    await post(DECK, { location: "MIRRA", includeMemorized: true });
    expect(notHeldAt(where.cards, "Mirra")).toBe(false);
  });

  it("deals cards that have a definition or are dance cards, and counts them the same way", async () => {
    const where = deckReturns([]);
    await post(DECK, { location: "Mirra" });
    expect(recitableIn(where.cards)).toBe(true);
    expect(recitableIn(where.counts)).toBe(true);
    expect(recitableIn(where.matched)).toBe(true);
  });

  // Owner request: an iPhone capitalizes "Dance", and the deck matched
  // categories exactly, so a card filed as "Dance" never came up under "dance".
  it('deals dance cards for categories ["Dance"], the way the Dance filter lists them', async () => {
    const where = deckReturns([danceCard()], [{ category: "dance", total: 7, remaining: 6 }]);
    const { inArray } = await import("drizzle-orm");
    const res = await post(DECK, { location: "Mirra", categories: ["Dance", " dance "] });
    expect(res.status).toBe(200);
    expect((await res.json()).cards.map((c: { id: string }) => c.id)).toEqual([CARD_ID]);
    expect(inArray).toHaveBeenCalledWith(LOWER_CATEGORY, ["dance"]);
    // The deal and the matched count narrow by it; the per-category counts never do.
    const narrowed = (w: unknown) => JSON.stringify(w).includes('"vs":["dance"]');
    expect(narrowed(where.cards)).toBe(true);
    expect(narrowed(where.matched)).toBe(true);
    expect(narrowed(where.counts)).toBe(false);
  });

  it("counts each category once, however a row stored its casing", async () => {
    const where = deckReturns([]);
    await post(DECK, { location: "Mirra" });
    expect(where.groupBy).toEqual(LOWER_CATEGORY);
  });

  it("deals a card stored as \" Dance\" under the category its count uses", async () => {
    deckReturns([danceCard({ category: " Dance" })], [{ category: "dance", total: 1, remaining: 1 }]);
    const res = await post(DECK, { location: "Mirra" });
    const body = await res.json();
    expect(body.cards[0].category).toBe("dance");
    expect(body.categories.map((c: { category: string }) => c.category)).toEqual(["dance"]);
  });

  it("returns how many cards the filters match at any place", async () => {
    deckReturns([danceCard()], [], 7);
    const res = await post(DECK, { location: "Mirra", categories: ["dance"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ total: 1, matched: 7 });
  });

  it("validates the new fields: search up to 255, memorizedAt not blank, includeMemorized a boolean", async () => {
    expect((await post(DECK, { location: "Mirra", search: "a".repeat(256) })).status).toBe(400);
    expect((await post(DECK, { location: "Mirra", memorizedAt: "" })).status).toBe(400);
    expect((await post(DECK, { location: "Mirra", memorizedAt: "   " })).status).toBe(400);
    expect((await post(DECK, { location: "Mirra", includeMemorized: "yes" })).status).toBe(400);
    expect(mockUpsertLocation).not.toHaveBeenCalled();
    deckReturns([]);
    expect((await post(DECK, { location: "Mirra", search: "a".repeat(255) })).status).toBe(200);
  });
});

describe("POST /api/knowledge/entries/:id/recite", () => {
  const attempt = (body: Record<string, unknown>) =>
    post(`/api/knowledge/entries/${CARD_ID}/recite`, { location: "Mirra", answer: "kernel log", ...body });

  it("404s an unknown card", async () => {
    cardIs(null);
    expect((await attempt({})).status).toBe(404);
  });

  it("403s someone else's card and 422s a card with nothing to recite", async () => {
    cardIs(card({ createdBy: "someone-else" }));
    expect((await attempt({})).status).toBe(403);
    cardIs(card({ definition: "  " }));
    expect((await attempt({})).status).toBe(422);
    expect(mockJudge).not.toHaveBeenCalled();
  });

  // Owner request: a dance card is recorded through /dance, never graded.
  it("422s a dance card before any grading", async () => {
    cardIs(danceCard({ category: "Dance" }));
    const res = await attempt({});
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("Dance cards are danced, not typed");
    // Ownership is still checked first.
    cardIs(danceCard({ createdBy: "someone-else" }));
    expect((await attempt({})).status).toBe(403);
    expect(mockJudge).not.toHaveBeenCalled();
    expect(mockUpsertLocation).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("lets anyone signed in recite a legacy ownerless card", async () => {
    cardIs(card({ createdBy: null }));
    mockJudge.mockResolvedValue({ correct: false, score: 10, feedback: "Not quite.", judge: "ai" });
    expect((await attempt({})).status).toBe(200);
  });

  it("returns one more hint per missed attempt and writes nothing", async () => {
    mockJudge.mockResolvedValue({ correct: false, score: 30, feedback: "Part of it.", judge: "ai" });
    cardIs(card());
    const first = await (await attempt({ attempt: 1 })).json();
    expect(first).toMatchObject({ correct: false, hintNumber: 1, hintsTotal: 3, hint: { kind: "example" } });
    cardIs(card());
    const second = await (await attempt({ attempt: 2 })).json();
    expect(second.hint.kind).toBe("opening");
    cardIs(card());
    const tenth = await (await attempt({ attempt: 10 })).json();
    expect(tenth).toMatchObject({ hintNumber: 3, hint: { kind: "shape" } });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockUpsertLocation).not.toHaveBeenCalled();
  });

  it("records the place on a pass, keeping what the card already held", async () => {
    cardIs(card());
    mockJudge.mockResolvedValue({ correct: true, score: 95, feedback: "Got it.", judge: "ai" });
    const { forUpdate, set } = lockedRow(["pmg"], ["pmg", "Mirra"], card);
    const res = await attempt({ location: "mirra" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ correct: true, memorizedAt: "Mirra", judge: "ai" });
    expect(body.entry.memorizationLocations).toEqual(["pmg", "Mirra"]);
    // The typed pass keeps its response shape: `added` belongs to /dance.
    expect(body).not.toHaveProperty("added");
    expect(forUpdate).toHaveBeenCalledWith("update");
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ memorizationLocations: ["pmg", "Mirra"], longTermMemorized: false })
    );
  });

  // SHAN-773: a pass at a place the card already holds merges to the stored
  // list, so updatedAt (sitemap lastmod, /terms order) is decided in the UPDATE.
  it("stamps updatedAt only when the merged locations differ from the stored ones", async () => {
    cardIs(card({ memorizationLocations: ["pmg", "Mirra"] }));
    mockJudge.mockResolvedValue({ correct: true, score: 95, feedback: "Got it.", judge: "ai" });
    const { set } = lockedRow(["pmg", "Mirra"], ["pmg", "Mirra"], card);
    expect((await attempt({ location: "mirra" })).status).toBe(200);
    const patch = (set.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(patch.memorizationLocations).toEqual(["pmg", "Mirra"]);
    expect(patch.updatedAt).not.toBeInstanceOf(Date);
    expect(patch.updatedAt.sql).toBe("case when ? then now() else ? end");
  });

  it("503s when grading has no fallback left", async () => {
    cardIs(card());
    mockJudge.mockRejectedValue(new Error("no model"));
    const res = await attempt({});
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain("no model");
  });

  it("validates the body", async () => {
    expect((await attempt({ answer: "   " })).status).toBe(400);
    expect((await attempt({ attempt: 0 })).status).toBe(400);
    expect((await post("/api/knowledge/entries/not-a-uuid/recite", { location: "x", answer: "y" })).status).toBe(400);
  });
});

// Owner request: "Nailed it" on a dance card records the place like a typed
// pass, with no grading, and says whether it added the place so Undo is exact.
describe("POST /api/knowledge/entries/:id/dance", () => {
  const DANCE = `/api/knowledge/entries/${CARD_ID}/dance`;
  const dance = (body: Record<string, unknown> = { location: "Mirra" }, headers?: Record<string, string>) =>
    post(DANCE, body, headers);

  it("401s anonymous callers", async () => {
    expect((await dance({ location: "Mirra" }, {})).status).toBe(401);
  });

  it("403s a PAT without knowledge:write", async () => {
    const res = await dance({ location: "Mirra" }, { "X-Test-User": ME, "X-Test-Token": "t", "X-Test-Scopes": "comments:write" });
    expect(res.status).toBe(403);
  });

  it("404s an unknown card, 403s someone else's and 422s a card that is not a dance card, writing nothing", async () => {
    cardIs(null);
    expect((await dance()).status).toBe(404);
    cardIs(danceCard({ createdBy: "someone-else" }));
    const theirs = await dance();
    expect(theirs.status).toBe(403);
    expect((await theirs.json()).error).toBe("You can only recite entries you created");
    cardIs(card({ category: "vocabulary" }));
    const typed = await dance();
    expect(typed.status).toBe(422);
    expect((await typed.json()).error).toBe("This entry is not a dance card");
    expect(mockUpsertLocation).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("400s a blank location, unknown keys and a bad id before reading the card", async () => {
    expect((await dance({ location: "   " })).status).toBe(400);
    expect((await dance({ location: "Mirra", answer: "x" })).status).toBe(400);
    expect((await post("/api/knowledge/entries/not-a-uuid/dance", { location: "Mirra" })).status).toBe(400);
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("records the saved place under the row lock and says it added it", async () => {
    cardIs(danceCard());
    const { forUpdate, set } = lockedRow(["pmg"], ["pmg", "Mirra"]);
    const res = await dance({ location: "mirra" });
    expect(res.status).toBe(200);
    expect(mockUpsertLocation).toHaveBeenCalledWith(ME, "mirra");
    expect(forUpdate).toHaveBeenCalledWith("update");
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ memorizationLocations: ["pmg", "Mirra"], longTermMemorized: false })
    );
    const body = await res.json();
    expect(body).toMatchObject({ memorizedAt: "Mirra", added: true });
    expect(body.entry.memorizationLocations).toEqual(["pmg", "Mirra"]);
    expect(mockJudge).not.toHaveBeenCalled();
  });

  it("says added: false when the card already holds the place in another casing, and changes nothing", async () => {
    cardIs(danceCard({ memorizationLocations: ["pmg", "MIRRA"] }));
    const { set } = lockedRow(["pmg", "MIRRA"], ["pmg", "MIRRA"]);
    const res = await dance({ location: "Mirra" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ memorizedAt: "Mirra", added: false });
    const patch = (set.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(patch.memorizationLocations).toEqual(["pmg", "MIRRA"]);
    // SHAN-773: updatedAt is decided inside the UPDATE, so an unchanged list keeps it.
    expect(patch.updatedAt.sql).toBe("case when ? then now() else ? end");
  });

  it("lets anyone signed in dance a legacy ownerless dance card", async () => {
    cardIs(danceCard({ createdBy: null }));
    lockedRow(["pmg"], ["pmg", "Mirra"]);
    expect((await dance()).status).toBe(200);
  });

  it("needs no definition: a dance card with only its name can be danced", async () => {
    cardIs(danceCard({ definition: null, memorizationLocations: null }));
    lockedRow(null, ["Mirra"]);
    const res = await dance();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ added: true, memorizedAt: "Mirra" });
  });

  it("counts a padded, capitalized category as dance", async () => {
    cardIs(danceCard({ category: " Dance " }));
    lockedRow(["pmg"], ["pmg", "Mirra"]);
    expect((await dance()).status).toBe(200);
  });

  it("404s when the card is deleted between the read and the lock", async () => {
    cardIs(danceCard());
    mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn({ select: () => ({ from: () => ({ where: () => ({ for: () => Promise.resolve([]) }) }) }) })
    );
    expect((await dance()).status).toBe(404);
  });
});
