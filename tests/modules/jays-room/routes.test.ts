// The owner's private page, through the whole app: who gets which answer, and
// that a refused write never reaches the database. Sign-in is real; the token
// table, the owner lookup and the page's row are stood in for.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";

const { checkPage, readPage, replacePage, writePage, tokens } = vi.hoisted(() => ({
  checkPage: vi.fn(),
  readPage: vi.fn(),
  replacePage: vi.fn(),
  writePage: vi.fn(),
  tokens: {
    pat_owner: { userId: "owner", scopes: ["trips:write"], tokenId: "1" },
    pat_owner_all: { userId: "owner", scopes: ["entries:write", "trips:write", "knowledge:write"], tokenId: "2" },
    pat_owner_other: { userId: "owner", scopes: ["entries:write"], tokenId: "3" },
    pat_stranger: { userId: "stranger", scopes: ["trips:write"], tokenId: "4" },
    pat_stranger_none: { userId: "stranger", scopes: [], tokenId: "5" },
  } as Record<string, unknown>,
}));

const SECRET = new TextEncoder().encode("test-secret-min-32-bytes-long-xxxx");
vi.mock("@/modules/auth/config", () => ({
  GOOGLE_CLIENT_ID: "test",
  JWT_SECRET: new TextEncoder().encode("test-secret-min-32-bytes-long-xxxx"),
}));
vi.mock("@/modules/auth/tokens", async (original) => ({
  ...(await original<typeof import("@/modules/auth/tokens")>()),
  lookupActiveToken: async (t: string) => tokens[t] ?? null,
}));
vi.mock("@/modules/courses/repo", async (original) => ({
  ...(await original<typeof import("@/modules/courses/repo")>()),
  isSiteOwner: async (id: string) => id === "owner",
}));
vi.mock("@/modules/jays-room/repo", () => ({ checkPage, readPage, replacePage, writePage }));
vi.mock("@/cron/ingest", () => ({ ingestActivities: vi.fn() }));
vi.mock("@/modules/shared/llm", () => ({ generateText: vi.fn() }));
vi.mock("@/db/client", () => ({ getPool: vi.fn(), getDb: () => ({}), pool: {}, db: {} }));

const { default: app } = await import("@/app");

const jwt = (userId: string) =>
  new SignJWT({ userId }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(SECRET);
const OWNER = await jwt("owner");
const STRANGER = await jwt("stranger");

const DOC = "<!doctype html><title>Stand-in</title><p>h\u00e9llo \u{1F600}</p>";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const STAMP = { size: Buffer.byteLength(DOC), sha256: sha(DOC), updatedAt: "2027-01-01T00:00:00.000Z" };

const call = (method: string, path: string, as?: string, init: RequestInit = {}) =>
  app.request(`/api/jays-room${path}`, {
    ...init,
    method,
    headers: { ...(as ? { Authorization: `Bearer ${as}` } : {}), ...(init.headers as object) },
  });
const putJson = (body: unknown, as: string | undefined = OWNER) =>
  call("PUT", "", as, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const putFile = (content: BlobPart, sha256?: string, as: string | undefined = OWNER) => {
  const form = new FormData();
  form.set("file", new File([content], "page.html", { type: "text/html" }));
  if (sha256 !== undefined) form.set("sha256", sha256);
  return call("PUT", "", as, { body: form });
};

const EDITED = DOC.replace("Stand-in", "Changed");
const EDIT = {
  base: sha(DOC),
  proof: sha(`jays-room:${DOC}`),
  edits: [{ old: "Stand-in", new: "Changed" }],
  sha256: sha(EDITED),
};
const patch = (body: unknown, as: string | undefined = OWNER) =>
  call("PATCH", "", as, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const ROUTES: [string, string][] = [["GET", ""], ["GET", "/check"], ["PUT", ""], ["PATCH", ""]];
const ask = (method: string, path: string, as?: string) =>
  method === "PUT" ? putJson({ html: DOC }, as ?? "") : method === "PATCH" ? patch(EDIT, as ?? "") : call(method, path, as);

beforeEach(() => {
  vi.clearAllMocks();
  checkPage.mockResolvedValue(STAMP);
  readPage.mockResolvedValue({ ...STAMP, html: DOC });
  replacePage.mockResolvedValue(STAMP);
  writePage.mockResolvedValue(STAMP);
});

const untouched = () => {
  expect(checkPage).not.toHaveBeenCalled();
  expect(readPage).not.toHaveBeenCalled();
  expect(replacePage).not.toHaveBeenCalled();
  expect(writePage).not.toHaveBeenCalled();
};

describe("who may do what", () => {
  it.each(ROUTES)("%s %s: signed out, and a dead token, get 401", async (method, path) => {
    for (const as of [undefined, "pat_revoked", "nonsense"]) {
      const res = await ask(method, path, as);
      expect(res.status).toBe(401);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    untouched();
  });

  it.each(ROUTES)("%s %s: another account gets the owner-only 403, whatever its token holds", async (method, path) => {
    for (const as of [STRANGER, "pat_stranger", "pat_stranger_none"]) {
      const res = await ask(method, path, as);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "site_owner_required" });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    untouched();
  });

  it("another account gets that 403 before its body is looked at", async () => {
    for (const html of ["", "a\0b", "x".repeat(2 * 1024 * 1024)]) {
      expect(await (await putJson({ html }, STRANGER)).json()).toMatchObject({ code: "site_owner_required" });
    }
  });

  it("no token reads the document, the owner's own included", async () => {
    for (const as of ["pat_owner", "pat_owner_all", "pat_owner_other"]) {
      const res = await call("GET", "", as);
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("Stand-in");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(readPage).not.toHaveBeenCalled();
  });

  it("the owner's session reads it", async () => {
    const res = await call("GET", "", OWNER);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ page: { ...STAMP, html: DOC } });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("the check and both writes take the owner's session, or a token with trips:write", async () => {
    for (const as of [OWNER, "pat_owner", "pat_owner_all"]) {
      for (const res of [await call("GET", "/check", as), await putJson({ html: DOC }, as), await patch(EDIT, as)]) {
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ page: STAMP });
        expect(res.headers.get("Cache-Control")).toBe("no-store");
      }
    }
  });

  it("an owner's token without the scope gets a 403 that names it", async () => {
    for (const res of [
      await call("GET", "/check", "pat_owner_other"),
      await putJson({ html: DOC }, "pat_owner_other"),
      await patch(EDIT, "pat_owner_other"),
    ]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toContain("trips:write");
    }
    untouched();
  });

  it("says so when nothing is stored", async () => {
    checkPage.mockResolvedValue(null);
    readPage.mockResolvedValue(null);
    expect(await (await call("GET", "/check", OWNER)).json()).toEqual({ page: null });
    expect(await (await call("GET", "", OWNER)).json()).toEqual({ page: null });
  });
});

describe("what it stores", () => {
  it("takes both body shapes, with or without the expected hash", async () => {
    for (const res of [
      await putJson({ html: DOC }),
      await putJson({ html: DOC, sha256: sha(DOC).toUpperCase() }),
      await putFile(DOC),
      await putFile(DOC, sha(DOC)),
    ]) {
      expect(res.status).toBe(200);
    }
    expect(writePage.mock.calls).toEqual([[DOC], [DOC], [DOC], [DOC]]);
  });

  it("keeps a byte order mark, so the hash of such a file still matches", async () => {
    const withMark = `\uFEFF${DOC}`;
    expect((await putFile(withMark, sha(withMark))).status).toBe(200);
    expect(writePage).toHaveBeenCalledWith(withMark);
  });

  it.each([
    ["empty", ""],
    ["blank", " \n\t "],
    ["with a NUL", "<p>a\0b</p>"],
  ])("refuses a document that is %s", async (_name, html) => {
    for (const res of [await putJson({ html }), await putFile(html)]) {
      expect(res.status).toBe(400);
      expect(typeof (await res.json()).error).toBe("string");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(writePage).not.toHaveBeenCalled();
  });

  it("counts the limit in bytes, not characters", async () => {
    const MB = 1024 * 1024;
    const fits = "\u00e9".repeat(MB / 2);
    for (const res of [await putJson({ html: fits }), await putFile(fits)]) expect(res.status).toBe(200);
    writePage.mockClear();
    for (const html of [`${fits}x`, "x".repeat(MB + 1), "x".repeat(8 * MB)]) {
      for (const res of [await putJson({ html }), await putFile(html)]) {
        expect(res.status).toBe(413);
        expect((await res.json()).error).toContain("too large");
      }
    }
    expect(writePage).not.toHaveBeenCalled();
  });

  it("answers 409 and stores nothing when the hash is another document's", async () => {
    const wrong = sha("something else");
    for (const res of [await putJson({ html: DOC, sha256: wrong }), await putFile(DOC, wrong)]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "sha256_mismatch" });
    }
    expect(writePage).not.toHaveBeenCalled();
  });

  // It could only be stored changed.
  const BAD = [0x3c, 0x70, 0x3e, 0xff, 0xfe];
  const refusedAsNotText = async (res: Response) => {
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("UTF-8");
    expect(writePage).not.toHaveBeenCalled();
  };

  it("refuses a file that is not UTF-8, with or without its hash", async () => {
    const bytes = new Uint8Array(BAD);
    await refusedAsNotText(await putFile(bytes));
    await refusedAsNotText(await putFile(bytes, createHash("sha256").update(bytes).digest("hex")));
  });

  it("refuses JSON that is not UTF-8, or that spells half a character pair", async () => {
    const text = new TextEncoder();
    const body = new Uint8Array([...text.encode('{"html":"'), ...BAD, ...text.encode('"}')]);
    await refusedAsNotText(await call("PUT", "", OWNER, { headers: { "Content-Type": "application/json" }, body }));
    await refusedAsNotText(await putJson({ html: "<p>\ud83d</p>" }));
  });

  it("refuses a body with no document, and a hash that is not one", async () => {
    const empty = new FormData();
    for (const res of [
      await putJson({}),
      await putJson(null),
      await putJson({ html: 5 }),
      await call("PUT", "", OWNER, { body: empty }),
      await call("PUT", "", OWNER, { headers: { "Content-Type": "application/json" }, body: "{" }),
      await putJson({ html: DOC, sha256: "abc" }),
      await putJson({ html: DOC, sha256: null }),
      await putFile(DOC, ""),
    ]) {
      expect(res.status).toBe(400);
    }
    expect(writePage).not.toHaveBeenCalled();
  });

  it("marks a failed write no-store too", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    writePage.mockRejectedValue(new Error("database down"));
    const res = await putJson({ html: DOC });
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    said.mockRestore();
  });
});

describe("changing pieces of it", () => {
  const refused = async (body: unknown, status: number, answer: object) => {
    const res = await patch(body);
    expect(res.status).toBe(status);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const said = await res.text();
    expect(JSON.parse(said)).toMatchObject(answer);
    expect(replacePage).not.toHaveBeenCalled();
    return said;
  };
  /** A call whose hashes are all right for these edits. */
  const right = (stored: string, edits: { old: string; new: string }[], result: string) => {
    readPage.mockResolvedValue({ size: Buffer.byteLength(stored), sha256: sha(stored), html: stored });
    return { base: sha(stored), proof: sha(`jays-room:${stored}`), edits, sha256: sha(result) };
  };

  it("stores the result against the base, and answers with what is stored", async () => {
    const res = await patch({ ...EDIT, base: EDIT.base.toUpperCase() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ page: STAMP });
    expect(replacePage.mock.calls).toEqual([[sha(DOC), EDITED]]);
    expect(writePage).not.toHaveBeenCalled();
  });

  it("refuses another base, and any base while nothing is stored", async () => {
    await refused({ ...EDIT, base: sha("another") }, 409, { code: "base_mismatch" });
    readPage.mockResolvedValue(null);
    await refused(EDIT, 409, { code: "base_mismatch" });
  });

  it("refuses when the document was replaced between the read and the write", async () => {
    replacePage.mockResolvedValue(null);
    const res = await patch(EDIT);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "base_mismatch" });
  });

  it("refuses edits that are not UTF-8", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ ...EDIT, edits: [{ old: "Stand-in", new: "caf#" }] }));
    bytes[bytes.indexOf(0x23)] = 0xe9;
    const res = await call("PATCH", "", OWNER, { headers: { "Content-Type": "application/json" }, body: bytes });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("UTF-8");
    untouched();
  });

  it("says which old text is not there exactly once", async () => {
    const edits = [EDIT.edits[0], { old: "not in it", new: "x" }];
    await refused({ ...EDIT, edits }, 409, { code: "old_text_count", edit: 1, found: 0 });
    await refused({ ...EDIT, edits: [{ old: "title", new: "x" }] }, 409, { code: "old_text_count", edit: 0, found: 2 });
  });

  it("refuses edits that overlap", async () => {
    const edits = [{ old: "Stand", new: "x" }, { old: "nd-in", new: "y" }];
    await refused({ ...EDIT, edits }, 409, { code: "edits_overlap", edit: 1 });
  });

  it("refuses a list that is too long without looking at its items", async () => {
    const started = performance.now();
    const edits = Array(900_000).fill(0);
    await refused({ ...EDIT, edits }, 400, { error: expect.stringContaining("1 to 100 edits") });
    await refused({ ...EDIT, edits: { length: 1 } }, 400, {});
    expect(performance.now() - started).toBeLessThan(1000);
    expect(readPage).not.toHaveBeenCalled();
  });

  it("caps one old text, and all of them together, before the document is read", async () => {
    const olds = (count: number, length: number) =>
      Array.from({ length: count }, (_, i) => ({ old: String(i).padStart(length, "x"), new: "y" }));
    await refused({ ...EDIT, edits: olds(1, 2001) }, 413, {});
    await refused({ ...EDIT, edits: [...olds(10, 2000), { old: "z", new: "" }] }, 413, {});
    expect(readPage).not.toHaveBeenCalled();
    await refused({ ...EDIT, edits: olds(10, 2000) }, 409, { code: "old_text_count" });
  });

  it("refuses a result with another hash", async () => {
    await refused({ ...EDIT, sha256: sha("another") }, 409, { code: "sha256_mismatch", sha256: sha(EDITED) });
  });

  it("holds the result to the same limits as a whole document", async () => {
    const MB = 1024 * 1024;
    const stored = `${"x".repeat(MB - 1)}!`;
    await refused(right(stored, [{ old: "!", new: "\u00e9" }], "?"), 413, {});
    await refused(right("<p>", [{ old: "<p>", new: " \n" }], " \n"), 400, { error: "The document is empty" });
    await refused(right("<p>", [{ old: "p", new: "\0" }], "<\0>"), 400, {});
    await refused(right("<p>", [{ old: "p", new: "\ud83d" }], "<?>"), 400, { error: expect.stringContaining("UTF-8") });
    await refused({ ...EDIT, edits: [{ old: "Stand-in", new: "x".repeat(8 * MB) }] }, 413, {});
    expect((await patch(right(stored, [{ old: "!", new: "?" }], `${stored.slice(0, -1)}?`))).status).toBe(200);
  });

  // A token may not read the document, so it must not learn what is in it here.
  it("without the proof, every guess at the text gets the same answer", async () => {
    const guesses = ["Stand-in", "title", "not in it"].map((old) => [{ old, new: "x" }]);
    // One that would change nothing, so that its result hash is known too.
    guesses.push([{ old: "Stand-in", new: "Stand-in" }]);
    const answers = new Set<string>();
    for (const proof of [sha(DOC), sha("jays-room:")]) {
      for (const edits of guesses) {
        answers.add(await refused({ ...EDIT, proof, edits, sha256: sha(DOC) }, 409, { code: "proof_mismatch" }));
      }
    }
    expect(answers.size).toBe(1);
  });

  it("never repeats the document or an edit in a refusal", async () => {
    const said = [
      await refused({ ...EDIT, edits: [{ old: "PRIVATE", new: "x" }] }, 409, {}),
      await refused({ ...EDIT, sha256: sha("another") }, 409, {}),
      await refused({ ...EDIT, edits: [{ old: "PRIVATE", new: 5 }] }, 400, {}),
    ].join();
    expect(said).not.toMatch(/PRIVATE|Stand-in|Changed/);
  });

  it("refuses a body that is not a full set of edits and hashes", async () => {
    const { proof: _proof, ...noProof } = EDIT;
    for (const body of [
      null,
      {},
      noProof,
      { ...EDIT, base: "abc" },
      { ...EDIT, sha256: undefined },
      { ...EDIT, edits: [] },
      { ...EDIT, edits: [{ old: "", new: "x" }] },
      { ...EDIT, edits: [{ old: "Stand-in" }] },
      { ...EDIT, edits: Array(101).fill(EDIT.edits[0]) },
    ]) {
      await refused(body, 400, {});
    }
    const res = await call("PATCH", "", OWNER, { headers: { "Content-Type": "application/json" }, body: "{" });
    expect(res.status).toBe(400);
  });
});
