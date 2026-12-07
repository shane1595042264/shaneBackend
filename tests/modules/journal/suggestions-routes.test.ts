// tests/modules/journal/suggestions-routes.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const {
  mockGetByDate,
  mockGetVersion,
  mockCreateSug,
  mockListSug,
  mockGetSug,
  mockInbox,
  mockApprove,
  mockReject,
  mockWithdraw,
  mockSelect,
} = vi.hoisted(() => ({
  mockGetByDate: vi.fn(),
  mockGetVersion: vi.fn(),
  mockCreateSug: vi.fn(),
  mockListSug: vi.fn(),
  mockGetSug: vi.fn(),
  mockInbox: vi.fn(),
  mockApprove: vi.fn(),
  mockReject: vi.fn(),
  mockWithdraw: vi.fn(),
  mockSelect: vi.fn(),
}));

vi.mock("@/modules/auth/user-prefs", () => ({
  getUserTimezone: vi.fn().mockResolvedValue("America/Chicago"),
  DEFAULT_TIMEZONE: "America/Chicago",
}));

vi.mock("@/modules/journal/entries-repo", () => ({
  getEntryByDate: mockGetByDate,
  listEntries: vi.fn(),
  createEntry: vi.fn(),
  softDeleteEntry: vi.fn(),
  hashContent: (s: string) => s,
}));
vi.mock("@/modules/journal/versions-repo", () => ({
  appendDirectVersion: vi.fn(),
  listVersions: vi.fn(),
  getVersion: mockGetVersion,
  revertToVersion: vi.fn(),
  VersionConflictError: class extends Error {
    constructor(public currentVersionNum: number) { super("VersionConflict"); this.name = "VersionConflict"; }
  },
}));
vi.mock("@/modules/journal/suggestions-repo", () => ({
  createSuggestion: mockCreateSug,
  listSuggestionsForEntry: mockListSug,
  getSuggestion: mockGetSug,
  inboxFor: mockInbox,
  approveSuggestion: mockApprove,
  rejectSuggestion: mockReject,
  withdrawSuggestion: mockWithdraw,
}));
vi.mock("@/db/client", () => ({ db: { select: mockSelect } }));
vi.mock("@/db/schema", () => ({
  journalEntries: { id: "id_col", authorId: "author_col" },
  journalVersions: {},
  journalSuggestions: {},
}));
// SHAN-475: every journal route now runs requireJournalMembership. These
// suites are about the routes, not the gate, so let everyone through here;
// the gate itself is covered in access-middleware.test.ts.
vi.mock("@/modules/journal/access-middleware", () => ({
  requireJournalMembership: async (_c: any, next: any) => { await next(); },
}));

vi.mock("@/modules/auth/middleware", () => ({
  optionalAuth: async (c: any, next: any) => { c.set("userId", c.req.header("X-Test-User") ?? null); c.set("tokenScopes", null); await next(); },
  requireAuth: async (c: any, next: any) => {
    const u = c.req.header("X-Test-User");
    if (!u) return c.json({ error: "auth" }, 401);
    c.set("userId", u);
    c.set("tokenScopes", null);
    await next();
  },
  requireScope: () => async (_c: any, next: any) => { await next(); },
  requireAnyScope: () => async (_c: any, next: any) => { await next(); },
}));

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  const t = Promise.resolve(rows);
  for (const m of ["from", "where", "limit"]) c[m] = vi.fn(() => c);
  Object.assign(c, { then: (r: any, j: any) => t.then(r, j) });
  return c;
}

import { journalRoutes } from "@/modules/journal/routes";
import { VersionConflictError } from "@/modules/journal/versions-repo";
import { SuggestionNotPendingError } from "@/modules/shared/domain-errors";

beforeEach(() => vi.clearAllMocks());
const app = new Hono().route("/api/journal", journalRoutes);

// Valid UUID for :id path params — routes now reject malformed UUIDs with 400.
const SID = "11111111-1111-4111-8111-111111111111";

describe("POST /api/journal/entries/:date/suggestions", () => {
  it("creates a suggestion when caller is non-author", async () => {
    mockGetByDate.mockResolvedValue({ entry: { id: "e1", authorId: "owner" }, currentVersion: { id: "v1", versionNum: 1 } });
    mockGetVersion.mockResolvedValue({ id: "v1", versionNum: 1, content: "original" });
    mockCreateSug.mockResolvedValue({ id: "s1", status: "pending" });
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({ base_version_num: 1, proposed_content: "edit" }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.suggestion.id).toBe("s1");
    expect(mockCreateSug).toHaveBeenCalledWith(expect.objectContaining({ entryId: "e1", proposerId: "stranger", baseVersionId: "v1", proposedContent: "edit" }));
  });

  it("returns 403 when entry author tries to suggest on own entry", async () => {
    mockGetByDate.mockResolvedValue({ entry: { id: "e1", authorId: "owner" }, currentVersion: { versionNum: 1 } });
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "owner" },
      body: JSON.stringify({ base_version_num: 1, proposed_content: "edit" }),
    });
    expect(res.status).toBe(403);
  });

  it("returns 401 without auth", async () => {
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base_version_num: 1, proposed_content: "edit" }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 when entry doesn't exist", async () => {
    mockGetByDate.mockResolvedValue(null);
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({ base_version_num: 1, proposed_content: "edit" }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 404 when base version doesn't exist", async () => {
    mockGetByDate.mockResolvedValue({ entry: { id: "e1", authorId: "owner" }, currentVersion: { versionNum: 1 } });
    mockGetVersion.mockResolvedValue(null);
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({ base_version_num: 999, proposed_content: "edit" }),
    });
    expect(res.status).toBe(404);
  });

  // SHAN-771: an unedited Submit used to file a pending suggestion that diffs
  // to nothing. Padding on either side does not make it a change.
  it("returns 422 and files nothing when proposed_content matches the base version (SHAN-771)", async () => {
    mockGetByDate.mockResolvedValue({ entry: { id: "e1", authorId: "owner" }, currentVersion: { id: "v2", versionNum: 2 } });
    mockGetVersion.mockResolvedValue({ id: "v1", versionNum: 1, content: "same body\n" });
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({ base_version_num: 1, proposed_content: "  same body  " }),
    });
    expect(res.status).toBe(422);
    expect(mockCreateSug).not.toHaveBeenCalled();
  });

  // SHAN-529: base_version_num is looked up against journal_versions.version_num,
  // an int4 column. Unbounded, 3000000000 reached Postgres and threw there.
  it("returns 400 when base_version_num is past the int4 ceiling (SHAN-529)", async () => {
    mockGetByDate.mockResolvedValue({ entry: { id: "e1", authorId: "owner" }, currentVersion: { versionNum: 1 } });
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({ base_version_num: 3_000_000_000, proposed_content: "edit" }),
    });
    expect(res.status).toBe(400);
    expect(mockGetVersion).not.toHaveBeenCalled();
    expect(mockCreateSug).not.toHaveBeenCalled();
  });

  // SHAN-398: proposed_content persists to the unbounded journal_suggestions
  // text column. Cap it at 100k chars, rejecting oversized payloads before the
  // repo (or the base-version lookup) runs.
  it("returns 400 when proposed_content exceeds the 100k cap (SHAN-398)", async () => {
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({ base_version_num: 1, proposed_content: "x".repeat(100_001) }),
    });
    expect(res.status).toBe(400);
    expect(mockCreateSug).not.toHaveBeenCalled();
  });

  // SHAN-431: whitespace-only proposed_content 400s instead of creating a blank suggestion.
  it("returns 400 on whitespace-only proposed_content (SHAN-431)", async () => {
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({ base_version_num: 1, proposed_content: "   \n\t " }),
    });
    expect(res.status).toBe(400);
    expect(mockCreateSug).not.toHaveBeenCalled();
  });
});

describe("GET /api/journal/entries/:date/suggestions", () => {
  it("returns the suggestion list for an entry", async () => {
    mockGetByDate.mockResolvedValue({ entry: { id: "e1" }, currentVersion: {} });
    mockListSug.mockResolvedValue([{ id: "s1" }, { id: "s2" }]);
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions");
    expect(res.status).toBe(200);
    expect((await res.json()).suggestions).toHaveLength(2);
  });

  it("forwards status filter to repo", async () => {
    mockGetByDate.mockResolvedValue({ entry: { id: "e1" }, currentVersion: {} });
    mockListSug.mockResolvedValue([]);
    await app.request("/api/journal/entries/2026-05-03/suggestions?status=approved");
    expect(mockListSug).toHaveBeenCalledWith("e1", "approved");
  });

  it("returns 404 when entry missing", async () => {
    mockGetByDate.mockResolvedValue(null);
    const res = await app.request("/api/journal/entries/2026-05-03/suggestions");
    expect(res.status).toBe(404);
  });
});

describe("GET /api/journal/suggestions/:id", () => {
  it("returns the suggestion", async () => {
    mockGetSug.mockResolvedValue({ id: "s1" });
    const res = await app.request(`/api/journal/suggestions/${SID}`);
    expect(res.status).toBe(200);
  });

  it("404 when missing", async () => {
    mockGetSug.mockResolvedValue(null);
    const res = await app.request(`/api/journal/suggestions/${SID}`);
    expect(res.status).toBe(404);
  });
});

describe("PATCH /api/journal/suggestions/:id/approve", () => {
  it("approves when caller is entry author with matching If-Match", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockApprove.mockResolvedValue({ id: "v2", versionNum: 2 });
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "If-Match": "1" },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).versionNum).toBe(2);
    expect(mockApprove).toHaveBeenCalledWith(SID, "owner", 1);
  });

  it("403 when caller is not the entry author", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "stranger", "If-Match": "1" },
    });
    expect(res.status).toBe(403);
  });

  it("428 when If-Match header missing", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner" },
    });
    expect(res.status).toBe(428);
  });

  it("409 on version conflict", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockApprove.mockRejectedValue(new VersionConflictError(5));
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "If-Match": "1" },
    });
    expect(res.status).toBe(409);
    expect((await res.json()).currentVersionNum).toBe(5);
  });

  it("404 when suggestion missing", async () => {
    mockGetSug.mockResolvedValue(null);
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "If-Match": "1" },
    });
    expect(res.status).toBe(404);
  });

  // SHAN-530: the repo re-reads the suggestion inside the transaction, so a
  // suggestion decided between the route's read and that re-read threw a plain
  // Error and surfaced as a 500. It is a state conflict, which is a 409.
  it("409s rather than 500s when the suggestion is no longer pending", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockApprove.mockRejectedValue(new SuggestionNotPendingError("approved"));
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "If-Match": "1" },
    });
    expect(res.status).toBe(409);
    expect((await res.json()).currentStatus).toBe("approved");
  });

  it("404s when the suggestion vanished inside the transaction", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockApprove.mockRejectedValue(new SuggestionNotPendingError(null));
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "If-Match": "1" },
    });
    expect(res.status).toBe(404);
  });
});

describe("PATCH /api/journal/suggestions/:id/reject", () => {
  it("rejects when caller is entry author", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockReject.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    const res = await app.request(`/api/journal/suggestions/${SID}/reject`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "owner" },
      body: JSON.stringify({ reason: "not for me" }),
    });
    expect(res.status).toBe(200);
    expect(mockReject).toHaveBeenCalledWith(SID, "owner", "not for me");
  });

  it("403 when caller is not entry author", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    const res = await app.request(`/api/journal/suggestions/${SID}/reject`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "stranger" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
  });

  // SHAN-430: a whitespace-only reason must not persist as blank/padded noise in
  // rejection_reason. The schema trims and collapses it to undefined so the repo
  // stores NULL ("no reason given") — same class as loans.description (SHAN-428).
  it("collapses a whitespace-only reason to undefined (SHAN-430)", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockReject.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    const res = await app.request(`/api/journal/suggestions/${SID}/reject`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "owner" },
      body: JSON.stringify({ reason: "   " }),
    });
    expect(res.status).toBe(200);
    expect(mockReject).toHaveBeenCalledWith(SID, "owner", undefined);
  });

  // SHAN-530: reject had no catch at all, so a second Reject on an already
  // decided suggestion answered 500 instead of 409.
  it("409s rather than 500s when the suggestion is no longer pending", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockReject.mockRejectedValue(new SuggestionNotPendingError("rejected"));
    const res = await app.request(`/api/journal/suggestions/${SID}/reject`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "owner" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).currentStatus).toBe("rejected");
  });

  // SHAN-430: a genuine reason is trimmed of incidental padding before persisting.
  it("trims incidental padding on a real reason (SHAN-430)", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockReject.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    const res = await app.request(`/api/journal/suggestions/${SID}/reject`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Test-User": "owner" },
      body: JSON.stringify({ reason: "  not for me  " }),
    });
    expect(res.status).toBe(200);
    expect(mockReject).toHaveBeenCalledWith(SID, "owner", "not for me");
  });
});

// SHAN-536: withdraw was the last suggestion handler wrapped in a bare catch
// that answered 403 for everything. The case this block replaces asserted that
// behaviour ("403 when withdrawSuggestion throws"), so it could not tell a
// non-proposer from an outage either. Each cause now gets its own answer, and
// `mockSelect` is set explicitly in every case — vi.clearAllMocks() clears calls
// but not implementations, so these used to inherit whichever chain the reject
// suite happened to leave behind.
describe("PATCH /api/journal/suggestions/:id/withdraw", () => {
  // Empty row set => entryDateById returns null => the activity write is
  // skipped, which keeps these tests about the status code.
  const noEntryDate = () => mockSelect.mockReturnValue(chain([]));

  it("withdraws when caller is the proposer", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", proposerId: "stranger", status: "pending" });
    noEntryDate();
    mockWithdraw.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    const res = await app.request(`/api/journal/suggestions/${SID}/withdraw`, {
      method: "PATCH",
      headers: { "X-Test-User": "stranger" },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).suggestion.status).toBe("withdrawn");
    expect(mockWithdraw).toHaveBeenCalledWith(SID, "stranger");
  });

  it("404s for an id that does not exist, without attempting the write", async () => {
    mockGetSug.mockResolvedValue(null);
    noEntryDate();
    const res = await app.request(`/api/journal/suggestions/${SID}/withdraw`, {
      method: "PATCH",
      headers: { "X-Test-User": "stranger" },
    });
    expect(res.status).toBe(404);
    expect(mockWithdraw).not.toHaveBeenCalled();
  });

  it("403s when the caller is not the proposer", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", proposerId: "stranger", status: "pending" });
    noEntryDate();
    const res = await app.request(`/api/journal/suggestions/${SID}/withdraw`, {
      method: "PATCH",
      headers: { "X-Test-User": "wrong" },
    });
    expect(res.status).toBe(403);
    expect(mockWithdraw).not.toHaveBeenCalled();
  });

  it("409s with currentStatus when the author decided it first", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", proposerId: "stranger", status: "pending" });
    noEntryDate();
    mockWithdraw.mockRejectedValue(new SuggestionNotPendingError("approved"));
    const res = await app.request(`/api/journal/suggestions/${SID}/withdraw`, {
      method: "PATCH",
      headers: { "X-Test-User": "stranger" },
    });
    expect(res.status).toBe(409);
    expect((await res.json()).currentStatus).toBe("approved");
  });

  it("404s when the suggestion vanished inside the transaction", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", proposerId: "stranger", status: "pending" });
    noEntryDate();
    mockWithdraw.mockRejectedValue(new SuggestionNotPendingError(null));
    const res = await app.request(`/api/journal/suggestions/${SID}/withdraw`, {
      method: "PATCH",
      headers: { "X-Test-User": "stranger" },
    });
    expect(res.status).toBe(404);
  });

  // The regression that matters most: an infrastructure failure must not be
  // dressed up as a refusal. A 403 tells the caller to stop and tells the logs
  // nothing; a 500 is retryable and reaches the error handler.
  it("does not answer 403 when the repo fails for an unrelated reason", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", proposerId: "stranger", status: "pending" });
    noEntryDate();
    mockWithdraw.mockRejectedValue(new Error("Connection terminated unexpectedly"));
    const res = await app.request(`/api/journal/suggestions/${SID}/withdraw`, {
      method: "PATCH",
      headers: { "X-Test-User": "stranger" },
    });
    expect(res.status).toBe(500);
  });
});

describe("GET /api/journal/inbox", () => {
  it("returns pending suggestions on author's entries", async () => {
    mockInbox.mockResolvedValue([
      { suggestion: { id: "s1" }, entry: { id: "e1", date: "2026-05-03" } },
    ]);
    const res = await app.request("/api/journal/inbox", { headers: { "X-Test-User": "owner" } });
    expect(res.status).toBe(200);
    expect((await res.json()).items).toHaveLength(1);
    expect(mockInbox).toHaveBeenCalledWith("owner");
  });

  it("401 without auth", async () => {
    const res = await app.request("/api/journal/inbox");
    expect(res.status).toBe(401);
  });
});

// SHAN-489: approve is the journal's other optimistic-concurrency write, and it
// broke the same way the blog's edit did — Vercel's edge turned the browser's
// If-Match into a 412 against our weak ETag after the approve had committed.
// X-If-Match is the proxy-safe alias; If-Match stays valid for direct callers.
describe("PATCH /api/journal/suggestions/:id/approve — X-If-Match alias", () => {
  it("accepts X-If-Match", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockApprove.mockResolvedValue({ id: "v2", versionNum: 2 });
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "X-If-Match": "1" },
    });
    expect(res.status).toBe(200);
    expect(mockApprove).toHaveBeenCalledWith(SID, "owner", 1);
  });

  it("prefers If-Match when both are sent", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    mockSelect.mockReturnValue(chain([{ authorId: "owner" }]));
    mockApprove.mockResolvedValue({ id: "v2", versionNum: 2 });
    await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "If-Match": "1", "X-If-Match": "9" },
    });
    expect(mockApprove).toHaveBeenCalledWith(SID, "owner", 1);
  });

  it("400 when X-If-Match is malformed", async () => {
    mockGetSug.mockResolvedValue({ id: "s1", entryId: "e1", status: "pending" });
    const res = await app.request(`/api/journal/suggestions/${SID}/approve`, {
      method: "PATCH",
      headers: { "X-Test-User": "owner", "X-If-Match": "nope" },
    });
    expect(res.status).toBe(400);
    expect(mockApprove).not.toHaveBeenCalled();
  });
});
