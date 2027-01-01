import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

// Mock the repo so we exercise the route logic (auth, validation, membership
// gating, status codes) without touching drizzle. Each route call may invoke
// multiple repo functions in sequence; mocking at the repo layer keeps the
// test surface tight.
const {
  mockCreateTripGroup,
  mockListGroupsForUser,
  mockGetGroupDetail,
  mockGetGroupBySlug,
  mockIsMember,
  mockAddMember,
  mockCreateIdea,
  mockGetIdeaById,
  mockDeleteIdeaById,
  mockSaveItinerary,
  mockSaveItineraryMerged,
  mockClearItinerary,
  mockConsolidateItinerary,
  mockCreateSuggestion,
  mockListSuggestions,
  mockGetSuggestionById,
  mockResolveSuggestion,
  mockApproveSuggestion,
  mockInsertUserPhoto,
  mockInsertUnsplashPhoto,
  mockListPhotos,
  mockGetPhotoMeta,
  mockGetPhotoBytes,
  mockDeletePhotoById,
  mockSearchUnsplashPhoto,
} = vi.hoisted(() => ({
  mockCreateTripGroup: vi.fn(),
  mockListGroupsForUser: vi.fn(),
  mockGetGroupDetail: vi.fn(),
  mockGetGroupBySlug: vi.fn(),
  mockIsMember: vi.fn(),
  mockAddMember: vi.fn(),
  mockCreateIdea: vi.fn(),
  mockGetIdeaById: vi.fn(),
  mockDeleteIdeaById: vi.fn(),
  mockSaveItinerary: vi.fn(),
  mockSaveItineraryMerged: vi.fn(),
  mockClearItinerary: vi.fn(),
  mockConsolidateItinerary: vi.fn(),
  mockCreateSuggestion: vi.fn(),
  mockListSuggestions: vi.fn(),
  mockGetSuggestionById: vi.fn(),
  mockResolveSuggestion: vi.fn(),
  mockApproveSuggestion: vi.fn(),
  mockInsertUserPhoto: vi.fn(),
  mockInsertUnsplashPhoto: vi.fn(),
  mockListPhotos: vi.fn(),
  mockGetPhotoMeta: vi.fn(),
  mockGetPhotoBytes: vi.fn(),
  mockDeletePhotoById: vi.fn(),
  mockSearchUnsplashPhoto: vi.fn(),
}));

vi.mock("@/modules/trip-groups/repo", () => ({
  createTripGroup: mockCreateTripGroup,
  listGroupsForUser: mockListGroupsForUser,
  getGroupDetail: mockGetGroupDetail,
  getGroupBySlug: mockGetGroupBySlug,
  isMember: mockIsMember,
  addMember: mockAddMember,
  createIdea: mockCreateIdea,
  getIdeaById: mockGetIdeaById,
  deleteIdeaById: mockDeleteIdeaById,
  saveItinerary: mockSaveItinerary,
  saveItineraryMerged: mockSaveItineraryMerged,
  clearItinerary: mockClearItinerary,
  createSuggestion: mockCreateSuggestion,
  listSuggestions: mockListSuggestions,
  getSuggestionById: mockGetSuggestionById,
  resolveSuggestion: mockResolveSuggestion,
  approveSuggestion: mockApproveSuggestion,
}));

vi.mock("@/modules/trip-groups/photos-repo", () => ({
  insertUserPhoto: mockInsertUserPhoto,
  insertUnsplashPhoto: mockInsertUnsplashPhoto,
  listPhotos: mockListPhotos,
  getPhotoMeta: mockGetPhotoMeta,
  getPhotoBytes: mockGetPhotoBytes,
  deletePhotoById: mockDeletePhotoById,
}));

vi.mock("@/modules/trip-groups/unsplash", () => ({
  searchUnsplashPhoto: mockSearchUnsplashPhoto,
}));

const {
  mockCreateNote, mockListNotes, mockGetNoteById, mockDeleteNoteById,
  mockCreateSection, mockListSections, mockGetSectionById, mockUpdateSection, mockDeleteSectionById,
  mockApplySectionItemDelta, mockGetUserName,
} = vi.hoisted(() => ({
  mockCreateNote: vi.fn(), mockListNotes: vi.fn(), mockGetNoteById: vi.fn(), mockDeleteNoteById: vi.fn(),
  mockCreateSection: vi.fn(), mockListSections: vi.fn(), mockGetSectionById: vi.fn(),
  mockUpdateSection: vi.fn(), mockDeleteSectionById: vi.fn(), mockApplySectionItemDelta: vi.fn(),
  mockGetUserName: vi.fn(),
}));

vi.mock("@/modules/trip-groups/notes-sections-repo", () => ({
  createNote: mockCreateNote,
  listNotes: mockListNotes,
  getNoteById: mockGetNoteById,
  deleteNoteById: mockDeleteNoteById,
  createSection: mockCreateSection,
  listSections: mockListSections,
  getSectionById: mockGetSectionById,
  updateSection: mockUpdateSection,
  applySectionItemDelta: mockApplySectionItemDelta,
  deleteSectionById: mockDeleteSectionById,
  getUserName: mockGetUserName,
}));

const { mockGetAccessTokenForUser, mockDeletePreviousExport, mockInsertEvents } = vi.hoisted(() => ({
  mockGetAccessTokenForUser: vi.fn(),
  mockDeletePreviousExport: vi.fn(),
  mockInsertEvents: vi.fn(),
}));

vi.mock("@/modules/integrations/calendar-connect", () => ({
  getAccessTokenForUser: mockGetAccessTokenForUser,
}));

// Keep the real buildEventsFromItinerary (pure) — mock only the Google calls.
vi.mock("@/modules/trip-groups/calendar-export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/trip-groups/calendar-export")>();
  return { ...actual, deletePreviousExport: mockDeletePreviousExport, insertEvents: mockInsertEvents };
});

// users-table timezone lookup inside the export route hits drizzle; stub the
// db client so no real pool is created.
vi.mock("@/db/client", () => {
  // The export route awaits select().from().where() directly; make where()
  // a thenable that also supports .limit() for any future chain shape.
  const rows = [{ timezone: "America/Chicago" }];
  const whereResult = {
    limit: async () => rows,
    then: (resolve: (v: unknown) => void) => resolve(rows),
  };
  return { db: { select: () => ({ from: () => ({ where: () => whereResult }) }) } };
});

// Mock only the LLM call; keep the real itinerarySchema export so the
// route's re-validation of stored blobs behaves exactly as in prod.
vi.mock("@/modules/trip-groups/consolidator", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/modules/trip-groups/consolidator")>();
  return { ...actual, consolidateItinerary: mockConsolidateItinerary };
});

// Storage caps have their own suite (storage-caps.test.ts); the owner has none.
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: async () => true }));

// Fake only the token resolution; keep the real requireBrowserSession so the
// PAT gate is exercised as shipped. X-Test-Scopes marks the caller as a PAT.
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

import { tripGroupsRoutes } from "@/modules/trip-groups/routes";
import { __resetRateLimitBuckets } from "@/modules/shared/rate-limit";

beforeEach(() => __resetRateLimitBuckets());

beforeEach(() => {
  vi.clearAllMocks();
});

const app = new Hono().route("/api/trip-groups", tripGroupsRoutes);

// itinerarySchema normalizes days by defaulting date/country to null
// (SHAN-277) — equality assertions against parsed output use this.
function enriched(itin: any) {
  return {
    ...itin,
    days: itin.days.map((d: any) => ({
      date: null,
      country: null,
      meals: { breakfast: null, lunch: null, dinner: null },
      ...d,
    })),
  };
}


const USER_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const GROUP_ID = "11111111-1111-1111-1111-111111111111";
const IDEA_ID = "22222222-2222-2222-2222-222222222222";
const SLUG = "tokyo-2026";

const groupRow = {
  id: GROUP_ID,
  slug: SLUG,
  title: "Tokyo 2026",
  ownerId: USER_A,
  createdAt: new Date("2026-06-01T00:00:00Z"),
  updatedAt: new Date("2026-06-01T00:00:00Z"),
};

describe("POST /api/trip-groups", () => {
  it("returns 401 without auth", async () => {
    const res = await app.request("/api/trip-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Tokyo" }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects empty title", async () => {
    const res = await app.request("/api/trip-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ title: "" }),
    });
    expect(res.status).toBe(400);
  });

  it("creates a group and returns 201", async () => {
    mockCreateTripGroup.mockResolvedValue(groupRow);
    const res = await app.request("/api/trip-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ title: "Tokyo 2026" }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.group.slug).toBe(SLUG);
    expect(body.group.title).toBe("Tokyo 2026");
    expect(mockCreateTripGroup).toHaveBeenCalledWith({ ownerId: USER_A, title: "Tokyo 2026" });
  });
});

describe("GET /api/trip-groups", () => {
  it("returns 401 without auth", async () => {
    const res = await app.request("/api/trip-groups");
    expect(res.status).toBe(401);
  });

  it("flags isOwner per group", async () => {
    mockListGroupsForUser.mockResolvedValue([
      { ...groupRow, memberCount: 2, ideaCount: 5 },
      { ...groupRow, id: "33333333-3333-3333-3333-333333333333", slug: "kyoto", ownerId: USER_B, memberCount: 1, ideaCount: 0 },
    ]);
    const res = await app.request("/api/trip-groups", {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.groups).toHaveLength(2);
    expect(body.groups[0].isOwner).toBe(true);
    expect(body.groups[1].isOwner).toBe(false);
    expect(body.groups[0].memberCount).toBe(2);
    expect(body.groups[0].ideaCount).toBe(5);
  });
});

describe("GET /api/trip-groups/:slug", () => {
  it("returns 404 when group missing", async () => {
    mockGetGroupDetail.mockResolvedValue(null);
    const res = await app.request(`/api/trip-groups/${SLUG}`, {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(404);
  });

  it("returns 403 when caller is not a member", async () => {
    mockGetGroupDetail.mockResolvedValue({
      ...groupRow,
      members: [{ userId: USER_A, name: "Shane", role: "owner", joinedAt: new Date() }],
      ideas: [],
    });
    const res = await app.request(`/api/trip-groups/${SLUG}`, {
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(GROUP_ID);
  });

  it("returns detail for a member", async () => {
    mockGetGroupDetail.mockResolvedValue({
      ...groupRow,
      members: [
        { userId: USER_A, name: "Shane", role: "owner", joinedAt: new Date("2026-06-01T00:00:00Z") },
        { userId: USER_B, name: "Friend", role: "member", joinedAt: new Date("2026-06-02T00:00:00Z") },
      ],
      ideas: [
        { id: IDEA_ID, groupId: GROUP_ID, authorId: USER_A, authorName: "Shane", body: "Visit Shibuya", createdAt: new Date("2026-06-03T00:00:00Z") },
      ],
    });
    const res = await app.request(`/api/trip-groups/${SLUG}`, {
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.group.members).toHaveLength(2);
    expect(body.group.ideas).toHaveLength(1);
    expect(body.group.ideas[0].body).toBe("Visit Shibuya");
    expect(body.group.isOwner).toBe(false);
    expect(body.group.inviteCode).toBe(GROUP_ID);
  });
});

describe("POST /api/trip-groups/:slug/join", () => {
  const join = (body: unknown, user = USER_B) =>
    app.request(`/api/trip-groups/${SLUG}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": user },
      body: JSON.stringify(body),
    });

  it("lets in someone with the group's invite code", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(false);
    mockAddMember.mockResolvedValue(true);
    const res = await join({ inviteCode: GROUP_ID });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ joined: true, alreadyMember: false });
    expect(mockAddMember).toHaveBeenCalledWith(GROUP_ID, USER_B);
  });

  it.each([{}, { inviteCode: "" }, { inviteCode: SLUG }, { inviteCode: "99999999-9999-4999-8999-999999999999" }])(
    "refuses someone who only knows the address: %j",
    async (body) => {
      mockGetGroupBySlug.mockResolvedValue(groupRow);
      mockIsMember.mockResolvedValue(false);
      const res = await join(body);
      expect(res.status).toBe(403);
      // The refusal must not hand over the code or the title.
      const text = await res.text();
      expect(text).not.toContain(GROUP_ID);
      expect(text).not.toContain(groupRow.title);
      expect(mockAddMember).not.toHaveBeenCalled();
    },
  );

  it("gives a missing group the same answer", async () => {
    mockIsMember.mockResolvedValue(false);
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    const real = await (await join({})).json();
    mockGetGroupBySlug.mockResolvedValue(null);
    const missing = await join({});
    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual(real);
  });

  it("reports alreadyMember=true to a member, with no code needed", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockAddMember.mockResolvedValue(false);
    const res = await join({}, USER_A);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ joined: false, alreadyMember: true });
  });
});

describe("POST /api/trip-groups/:slug/ideas", () => {
  it("rejects non-members with 403", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(false);
    const res = await app.request(`/api/trip-groups/${SLUG}/ideas`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ body: "Visit Shibuya" }),
    });
    expect(res.status).toBe(403);
  });

  it("rejects empty body", async () => {
    const res = await app.request(`/api/trip-groups/${SLUG}/ideas`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ body: "" }),
    });
    expect(res.status).toBe(400);
  });

  it("creates an idea and returns 201", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockCreateIdea.mockResolvedValue({
      id: IDEA_ID,
      groupId: GROUP_ID,
      authorId: USER_A,
      authorName: "Shane",
      body: "Visit Shibuya",
      createdAt: new Date("2026-06-03T00:00:00Z"),
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/ideas`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ body: "  Visit Shibuya  " }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.idea.body).toBe("Visit Shibuya");
    expect(mockCreateIdea).toHaveBeenCalledWith({
      groupId: GROUP_ID,
      authorId: USER_A,
      body: "Visit Shibuya",
    });
  });
});

describe("DELETE /api/trip-groups/:slug/ideas/:ideaId", () => {
  it("returns 403 when caller is not the idea author", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetIdeaById.mockResolvedValue({ id: IDEA_ID, groupId: GROUP_ID, authorId: USER_A });
    const res = await app.request(`/api/trip-groups/${SLUG}/ideas/${IDEA_ID}`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(403);
  });

  it("returns 404 when idea belongs to a different group", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetIdeaById.mockResolvedValue({
      id: IDEA_ID,
      groupId: "99999999-9999-9999-9999-999999999999",
      authorId: USER_A,
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/ideas/${IDEA_ID}`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(404);
  });

  it("deletes when caller is the author", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetIdeaById.mockResolvedValue({ id: IDEA_ID, groupId: GROUP_ID, authorId: USER_A });
    mockDeleteIdeaById.mockResolvedValue(true);
    const res = await app.request(`/api/trip-groups/${SLUG}/ideas/${IDEA_ID}`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(204);
  });
});

describe("POST /api/trip-groups/:slug/itinerary/consolidate", () => {
  const ITINERARY = {
    summary: "Three days across central Tokyo.",
    days: [
      {
        day: 1,
        title: "Shibuya + Shinjuku",
        location: "Tokyo",
        activities: [{ time: "09:00", title: "Meiji Shrine", notes: null }],
      },
    ],
  };

  const detailWithIdeas = {
    ...groupRow,
    itinerary: null,
    itineraryGeneratedAt: null,
    members: [
      { userId: USER_A, name: "Shane", role: "owner", joinedAt: new Date("2026-06-01T00:00:00Z") },
      { userId: USER_B, name: "Ben", role: "member", joinedAt: new Date("2026-06-02T00:00:00Z") },
    ],
    ideas: [
      {
        id: IDEA_ID,
        groupId: GROUP_ID,
        authorId: USER_B,
        authorName: "Ben",
        body: "Meiji Shrine early morning",
        createdAt: new Date("2026-06-03T00:00:00Z"),
      },
    ],
  };

  it("returns 401 without auth", async () => {
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 when group missing", async () => {
    mockGetGroupDetail.mockResolvedValue(null);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(404);
  });

  // SHAN-273: non-owner members no longer get 403 — their consolidation
  // lands as a pending suggestion. See "itinerary suggestions (SHAN-273)".

  it("returns 400 when the idea inbox is empty", async () => {
    mockGetGroupDetail.mockResolvedValue({ ...detailWithIdeas, ideas: [] });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(400);
    expect(mockConsolidateItinerary).not.toHaveBeenCalled();
  });

  // Runs the route's merge callback against `stored`, standing in for the
  // row-locked read inside saveItineraryMerged.
  function mergeOnto(stored: unknown) {
    mockSaveItineraryMerged.mockImplementation(async (_id: string, merge: (s: unknown) => unknown) => {
      const itinerary = merge(stored);
      return itinerary === null
        ? "invalid"
        : { itinerary, itineraryGeneratedAt: new Date("2026-06-10T12:00:00Z") };
    });
  }

  it("consolidates, persists, and returns the itinerary for the owner", async () => {
    mockGetGroupDetail.mockResolvedValue(detailWithIdeas);
    mockConsolidateItinerary.mockResolvedValue({
      itinerary: ITINERARY,
      modelUsed: "claude-sonnet-4-20250514",
    });
    mergeOnto(null);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itinerary.summary).toBe(ITINERARY.summary);
    expect(body.itineraryGeneratedAt).toBe("2026-06-10T12:00:00.000Z");
    expect(mockSaveItineraryMerged).toHaveBeenCalledWith(GROUP_ID, expect.any(Function));
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    // No stored itinerary → LLM gets no base to refine.
    expect(mockConsolidateItinerary).toHaveBeenCalledWith(
      expect.objectContaining({ existingItinerary: null }),
    );
  });

  it("passes a previously stored itinerary to the LLM as the base", async () => {
    mockGetGroupDetail.mockResolvedValue({ ...detailWithIdeas, itinerary: ITINERARY });
    mockConsolidateItinerary.mockResolvedValue({
      itinerary: ITINERARY,
      modelUsed: "claude-sonnet-4-20250514",
    });
    mergeOnto(ITINERARY);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    expect(mockConsolidateItinerary).toHaveBeenCalledWith(
      expect.objectContaining({ existingItinerary: enriched(ITINERARY) }),
    );
  });

  describe("edits that land during the LLM call are kept (SHAN-568)", () => {
    const day = (n: number, title: string) => ({ day: n, title, location: null, activities: [] });
    // What the route read before calling the model.
    const BASE = { summary: "Trip.", days: [day(1, "One"), day(2, "Two"), day(3, "Three")] };
    // The model refined day 1 and added day 4; days 2-3 are its copy of BASE.
    const AI = {
      summary: "Trip.",
      days: [day(1, "One, refined"), day(2, "Two"), day(3, "Three"), day(4, "Four")],
    };
    // Meanwhile the owner approved a suggestion for day 3 and renamed the trip.
    const STORED = { summary: "Trip, renamed.", days: [day(1, "One"), day(2, "Two"), day(3, "Three, approved")] };

    it("applies only the days the model changed onto the itinerary as stored now", async () => {
      mockGetGroupDetail.mockResolvedValue({ ...detailWithIdeas, itinerary: BASE });
      mockConsolidateItinerary.mockResolvedValue({ itinerary: enriched(AI), modelUsed: "m" });
      mergeOnto(STORED);
      const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
        method: "POST",
        headers: { "X-Test-User": USER_A },
      });
      expect(res.status).toBe(200);
      expect(mockSaveItinerary).not.toHaveBeenCalled();
      const body = await res.json();
      expect(body.itinerary.summary).toBe("Trip, renamed.");
      expect(body.itinerary.days.map((d: { title: string }) => d.title)).toEqual([
        "One, refined",
        "Two",
        "Three, approved",
        "Four",
      ]);
    });

    it("a reset during the call leaves the model's itinerary as the whole result", async () => {
      mockGetGroupDetail.mockResolvedValue({ ...detailWithIdeas, itinerary: BASE });
      mockConsolidateItinerary.mockResolvedValue({ itinerary: enriched(AI), modelUsed: "m" });
      mergeOnto(null);
      const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
        method: "POST",
        headers: { "X-Test-User": USER_A },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.itinerary.days).toHaveLength(4);
    });

    it("409 when the merge would leave no valid itinerary", async () => {
      mockGetGroupDetail.mockResolvedValue({ ...detailWithIdeas, itinerary: BASE });
      mockConsolidateItinerary.mockResolvedValue({ itinerary: enriched(AI), modelUsed: "m" });
      mockSaveItineraryMerged.mockResolvedValue("invalid");
      const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
        method: "POST",
        headers: { "X-Test-User": USER_A },
      });
      expect(res.status).toBe(409);
      expect(mockSaveItinerary).not.toHaveBeenCalled();
    });
  });

  it("maps LLM-chain exhaustion to 502 and does not persist", async () => {
    mockGetGroupDetail.mockResolvedValue(detailWithIdeas);
    mockConsolidateItinerary.mockRejectedValue(
      new Error("All LLM providers failed. Anthropic: boom; Groq: bust"),
    );
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(502);
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    expect(mockSaveItineraryMerged).not.toHaveBeenCalled();
  });

  it("maps invalid AI output to 502", async () => {
    mockGetGroupDetail.mockResolvedValue(detailWithIdeas);
    mockConsolidateItinerary.mockRejectedValue(
      new Error("AI itinerary failed schema validation (model: x): days: Required"),
    );
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(502);
  });

  it("GET detail carries itinerary + itineraryGeneratedAt", async () => {
    mockGetGroupDetail.mockResolvedValue({
      ...detailWithIdeas,
      itinerary: ITINERARY,
      itineraryGeneratedAt: new Date("2026-06-10T12:00:00Z"),
    });
    const res = await app.request(`/api/trip-groups/${SLUG}`, {
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.group.itinerary.days).toHaveLength(1);
    expect(body.group.itineraryGeneratedAt).toBe("2026-06-10T12:00:00.000Z");
  });
});

describe("itinerary suggestions (SHAN-273)", () => {
  const SUGG_ID = "44444444-4444-4444-4444-444444444444";
  const ITIN = {
    summary: "Two days in Tokyo.",
    days: [
      { day: 1, title: "Shibuya", location: "Tokyo", activities: [{ time: null, title: "Crossing", notes: null }] },
    ],
  };
  const memberDetail = {
    ...groupRow,
    itinerary: null,
    itineraryGeneratedAt: null,
    members: [
      { userId: USER_A, name: "Shane", role: "owner", joinedAt: new Date("2026-06-01T00:00:00Z") },
      { userId: USER_B, name: "Ben", role: "member", joinedAt: new Date("2026-06-02T00:00:00Z") },
    ],
    ideas: [
      { id: IDEA_ID, groupId: GROUP_ID, authorId: USER_B, authorName: "Ben", body: "Shibuya crossing", createdAt: new Date("2026-06-03T00:00:00Z") },
    ],
  };
  const suggestionRow = {
    id: SUGG_ID,
    groupId: GROUP_ID,
    authorId: USER_B,
    authorName: "Ben",
    itinerary: ITIN,
    changedDays: [1],
    summaryChanged: true,
    note: null,
    status: "pending",
    createdAt: new Date("2026-06-10T10:00:00Z"),
    resolvedAt: null,
    resolvedBy: null,
  };

  it("non-owner consolidate creates a pending suggestion instead of writing", async () => {
    mockGetGroupDetail.mockResolvedValue(memberDetail);
    mockConsolidateItinerary.mockResolvedValue({ itinerary: ITIN, modelUsed: "m" });
    mockCreateSuggestion.mockResolvedValue(suggestionRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.suggestion.id).toBe(SUGG_ID);
    expect(body.suggestion.status).toBe("pending");
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    expect(mockCreateSuggestion).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: GROUP_ID,
        authorId: USER_B,
        changedDays: [1],
        summaryChanged: true,
      }),
    );
  });

  it("non-owner consolidate that returns the base unchanged files no suggestion (SHAN-745)", async () => {
    mockGetGroupDetail.mockResolvedValue({ ...memberDetail, itinerary: ITIN });
    // The real consolidator returns schema-parsed output, defaults filled in.
    mockConsolidateItinerary.mockResolvedValue({ itinerary: enriched(ITIN), modelUsed: "m" });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestion: null, unchanged: true, modelUsed: "m" });
    expect(mockCreateSuggestion).not.toHaveBeenCalled();
    expect(mockSaveItinerary).not.toHaveBeenCalled();
  });

  it("owner consolidate still writes directly", async () => {
    mockGetGroupDetail.mockResolvedValue(memberDetail);
    mockConsolidateItinerary.mockResolvedValue({ itinerary: ITIN, modelUsed: "m" });
    mockSaveItineraryMerged.mockResolvedValue({
      itinerary: ITIN,
      itineraryGeneratedAt: new Date("2026-06-10T11:00:00Z"),
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    expect(mockCreateSuggestion).not.toHaveBeenCalled();
    expect(mockSaveItineraryMerged).toHaveBeenCalled();
  });

  it("non-member consolidate is 403", async () => {
    mockGetGroupDetail.mockResolvedValue({ ...memberDetail, members: [memberDetail.members[0]] });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/consolidate`, {
      method: "POST",
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(403);
  });

  it("lists suggestions with pairwise conflicts on overlapping changedDays", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    const other = { ...suggestionRow, id: "55555555-5555-5555-5555-555555555555", changedDays: [1, 2] };
    const disjoint = { ...suggestionRow, id: "66666666-6666-6666-6666-666666666666", changedDays: [9] };
    const resolved = { ...suggestionRow, id: "77777777-7777-7777-7777-777777777777", status: "rejected", changedDays: [1] };
    mockListSuggestions.mockResolvedValue([suggestionRow, other, disjoint, resolved]);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/suggestions`, {
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const byId = Object.fromEntries(body.suggestions.map((s: any) => [s.id, s]));
    expect(byId[SUGG_ID].conflictsWith).toEqual(["55555555-5555-5555-5555-555555555555"]);
    expect(byId["66666666-6666-6666-6666-666666666666"].conflictsWith).toEqual([]);
    // resolved suggestions never conflict
    expect(byId["77777777-7777-7777-7777-777777777777"].conflictsWith).toEqual([]);
  });

  // Runs the route's real merge callback against `stored`, the way the repo
  // does inside its transaction, and reports what it would write.
  function approveAgainst(stored: unknown) {
    mockApproveSuggestion.mockImplementation(
      async (_g: string, _s: string, _u: string, merge: (s: unknown) => unknown) => {
        const itinerary = merge(stored);
        if (itinerary === null) return "invalid";
        return { itinerary, itineraryGeneratedAt: new Date("2026-06-10T12:00:00Z") };
      },
    );
  }

  it("approve applies the suggestion itinerary and resolves it", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetSuggestionById.mockResolvedValue(suggestionRow);
    approveAgainst(null);
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/suggestions/${SUGG_ID}/approve`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(200);
    expect(mockApproveSuggestion).toHaveBeenCalledWith(GROUP_ID, SUGG_ID, USER_A, expect.any(Function));
    const body = await res.json();
    expect(body.itinerary).toEqual(enriched(ITIN));
    expect(mockSaveItinerary).not.toHaveBeenCalled();
  });

  it("approve keeps days the suggestion did not change (SHAN-563)", async () => {
    // Filed against a one-day itinerary; since then the owner added day 2 and
    // rewrote the summary. The suggestion only changed day 1.
    const stored = {
      summary: "Owner's newer summary.",
      days: [
        { day: 1, title: "Old day one", location: "Tokyo", activities: [] },
        { day: 2, title: "Owner added", location: "Kyoto", activities: [] },
      ],
    };
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetSuggestionById.mockResolvedValue({ ...suggestionRow, summaryChanged: false });
    approveAgainst(stored);
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/suggestions/${SUGG_ID}/approve`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itinerary.summary).toBe("Owner's newer summary.");
    expect(body.itinerary.days.map((d: any) => d.title)).toEqual(["Shibuya", "Owner added"]);
  });

  it("approve is 409 when the merge would leave no valid itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    // The suggestion removed day 2, which is all that is left now.
    mockGetSuggestionById.mockResolvedValue({ ...suggestionRow, changedDays: [2] });
    approveAgainst({
      summary: "Only day two left.",
      days: [{ day: 2, title: "Kyoto", location: "Kyoto", activities: [] }],
    });
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/suggestions/${SUGG_ID}/approve`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/invalid/);
  });

  it("approve by non-owner is 403", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/suggestions/${SUGG_ID}/approve`,
      { method: "POST", headers: { "X-Test-User": USER_B } },
    );
    expect(res.status).toBe(403);
    expect(mockApproveSuggestion).not.toHaveBeenCalled();
  });

  it("approve of an already-resolved suggestion is 409 and does not write", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetSuggestionById.mockResolvedValue(suggestionRow);
    mockApproveSuggestion.mockResolvedValue("resolved");
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/suggestions/${SUGG_ID}/approve`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(409);
    expect(mockSaveItinerary).not.toHaveBeenCalled();
  });

  it("reject resolves without applying", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetSuggestionById.mockResolvedValue(suggestionRow);
    mockResolveSuggestion.mockResolvedValue({ id: SUGG_ID, status: "rejected", resolvedAt: new Date() });
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/suggestions/${SUGG_ID}/reject`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(200);
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    expect(mockResolveSuggestion).toHaveBeenCalledWith(SUGG_ID, "rejected", USER_A);
  });

  it("suggestion from another group 404s on approve", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockGetSuggestionById.mockResolvedValue({ ...suggestionRow, groupId: "99999999-9999-9999-9999-999999999999" });
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/suggestions/${SUGG_ID}/approve`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(404);
  });
});

describe("itinerary photos (SHAN-275)", () => {
  const PHOTO_ID = "88888888-8888-8888-8888-888888888888";
  const photoMeta = {
    id: PHOTO_ID,
    groupId: GROUP_ID,
    day: 1,
    uploaderId: USER_B,
    source: "user",
    mimeType: "image/png",
    byteSize: 4,
    externalUrl: null,
    attribution: null,
    createdAt: new Date("2026-06-10T10:00:00Z"),
  };
  const groupWithItin = {
    ...groupRow,
    itinerary: {
      summary: "Trip",
      days: [
        { day: 1, title: "A", location: "Athens", activities: [] },
        { day: 2, title: "B", location: "Rome", activities: [] },
        { day: 3, title: "C", location: null, activities: [] },
      ],
    },
    itineraryGeneratedAt: new Date(),
  };

  it("raw route is public: 404 (not 401) without auth for a missing photo", async () => {
    mockGetPhotoBytes.mockResolvedValue(null);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos/${PHOTO_ID}/raw`);
    expect(res.status).toBe(404);
  });

  it("raw route streams stored bytes with the stored mime", async () => {
    mockGetPhotoBytes.mockResolvedValue({
      mimeType: "image/png",
      byteSize: 4,
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos/${PHOTO_ID}/raw`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("list is member-gated", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(false);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos`, {
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(403);
  });

  it("list maps user rows to the raw route and unsplash rows to the hotlink", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockListPhotos.mockResolvedValue([
      photoMeta,
      { ...photoMeta, id: "99999999-9999-9999-9999-999999999999", source: "unsplash", uploaderId: null, externalUrl: "https://images.unsplash.com/x", attribution: "Photo by Y on Unsplash" },
    ]);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos`, {
      headers: { "X-Test-User": USER_B },
    });
    const body = await res.json();
    expect(body.photos[0].url).toBe(`/api/trip-groups/${SLUG}/itinerary/photos/${PHOTO_ID}/raw`);
    expect(body.photos[1].url).toBe("https://images.unsplash.com/x");
    expect(body.photos[1].attribution).toContain("Unsplash");
  });

  it("upload sniffs magic bytes and stores for a valid day", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockInsertUserPhoto.mockResolvedValue(photoMeta);
    // Real PNG magic bytes so sniffImageMime (unmocked, pure) accepts it.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const form = new FormData();
    form.append("file", new File([png], "x.png", { type: "image/png" }));
    form.append("day", "1");
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos`, {
      method: "POST",
      headers: { "X-Test-User": USER_B },
      body: form,
    });
    expect(res.status).toBe(201);
    expect(mockInsertUserPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: GROUP_ID, day: 1, uploaderId: USER_B, mimeType: "image/png" }),
    );
  });

  it("upload rejects a non-image payload with 415", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    const form = new FormData();
    form.append("file", new File([new Uint8Array([1, 2, 3, 4])], "x.txt", { type: "text/plain" }));
    form.append("day", "1");
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos`, {
      method: "POST",
      headers: { "X-Test-User": USER_B },
      body: form,
    });
    expect(res.status).toBe(415);
  });

  it("upload rejects a bad day", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.append("file", new File([png], "x.png", { type: "image/png" }));
    form.append("day", "0");
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos`, {
      method: "POST",
      headers: { "X-Test-User": USER_B },
      body: form,
    });
    expect(res.status).toBe(400);
  });

  it("delete allowed for uploader, forbidden for an unrelated member", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, ownerId: USER_A });
    mockGetPhotoMeta.mockResolvedValue(photoMeta); // uploaded by USER_B
    mockDeletePhotoById.mockResolvedValue(true);
    const asUploader = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/photos/${PHOTO_ID}`,
      { method: "DELETE", headers: { "X-Test-User": USER_B } },
    );
    expect(asUploader.status).toBe(204);
    const STRANGER = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const asStranger = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/photos/${PHOTO_ID}`,
      { method: "DELETE", headers: { "X-Test-User": STRANGER } },
    );
    expect(asStranger.status).toBe(403);
  });

  it("unsplash-fill is owner-only and 400 without an itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: null });
    const nonOwner = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/photos/unsplash-fill`,
      { method: "POST", headers: { "X-Test-User": USER_B } },
    );
    expect(nonOwner.status).toBe(403);
    const noItin = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/photos/unsplash-fill`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(noItin.status).toBe(400);
  });

  it("unsplash-fill covers located days without photos and skips failures", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupWithItin);
    // day 1 already covered; day 2 (Rome) needs a photo; day 3 has no location
    mockListPhotos.mockResolvedValue([photoMeta]);
    mockSearchUnsplashPhoto.mockResolvedValue({ url: "https://images.unsplash.com/rome", attribution: "Photo by Z on Unsplash" });
    mockInsertUnsplashPhoto.mockResolvedValue({
      ...photoMeta, id: "99999999-9999-9999-9999-999999999999", day: 2, source: "unsplash", uploaderId: null,
      externalUrl: "https://images.unsplash.com/rome", attribution: "Photo by Z on Unsplash",
    });
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/photos/unsplash-fill`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.photos).toHaveLength(1);
    expect(mockSearchUnsplashPhoto).toHaveBeenCalledTimes(1);
    expect(mockSearchUnsplashPhoto).toHaveBeenCalledWith("Rome");
  });

  it("unsplash-fill surfaces total failure as 502", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupWithItin);
    mockListPhotos.mockResolvedValue([]);
    mockSearchUnsplashPhoto.mockRejectedValue(new Error("Unsplash API error 401: bad key"));
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/photos/unsplash-fill`,
      { method: "POST", headers: { "X-Test-User": USER_A } },
    );
    expect(res.status).toBe(502);
  });
});

describe("PUT /api/trip-groups/:slug/itinerary (SHAN-276)", () => {
  const ITIN = {
    summary: "Edited trip.",
    days: [
      { day: 1, title: "Edited day", location: "Tokyo", activities: [{ time: "10:00", title: "New stop", notes: null }] },
    ],
  };

  it("owner edit writes directly", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date("2026-06-10T13:00:00Z") });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: ITIN }),
    });
    expect(res.status).toBe(200);
    expect(mockSaveItinerary).toHaveBeenCalledWith(GROUP_ID, enriched(ITIN));
    expect(mockCreateSuggestion).not.toHaveBeenCalled();
  });

  it("owner whole-itinerary save that changes nothing answers unchanged and skips the photo fill (SHAN-776)", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date("2026-06-01T09:00:00Z"), unchanged: true });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: ITIN }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.unchanged).toBe(true);
    expect(body.itineraryGeneratedAt).toBe("2026-06-01T09:00:00.000Z");
    expect(mockListPhotos).not.toHaveBeenCalled();
  });

  it("member edit lands as a pending suggestion with computed changedDays", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: null });
    mockIsMember.mockResolvedValue(true);
    mockCreateSuggestion.mockResolvedValue({
      id: "44444444-4444-4444-4444-444444444444",
      groupId: GROUP_ID,
      authorId: USER_B,
      authorName: "Ben",
      itinerary: ITIN,
      changedDays: [1],
      note: "Manual edit",
      status: "pending",
      createdAt: new Date("2026-06-10T13:00:00Z"),
      resolvedAt: null,
      resolvedBy: null,
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ itinerary: ITIN }),
    });
    expect(res.status).toBe(201);
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    expect(mockCreateSuggestion).toHaveBeenCalledWith(
      expect.objectContaining({
        authorId: USER_B,
        changedDays: [1],
        summaryChanged: true,
        note: "Manual edit",
      }),
    );
  });

  it("member save that changes nothing files no suggestion (SHAN-745)", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: ITIN });
    mockIsMember.mockResolvedValue(true);
    for (const body of [{ itinerary: ITIN }, { itinerary: ITIN, base: ITIN }]) {
      const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ suggestion: null, unchanged: true });
    }
    expect(mockCreateSuggestion).not.toHaveBeenCalled();
    expect(mockSaveItinerary).not.toHaveBeenCalled();
  });

  it("member edit that keeps the summary records summaryChanged false (SHAN-563)", async () => {
    mockGetGroupBySlug.mockResolvedValue({
      ...groupRow,
      itinerary: { ...ITIN, days: [{ ...ITIN.days[0], title: "Before" }] },
    });
    mockIsMember.mockResolvedValue(true);
    mockCreateSuggestion.mockResolvedValue({
      id: "44444444-4444-4444-4444-444444444444",
      groupId: GROUP_ID,
      authorId: USER_B,
      authorName: "Ben",
      itinerary: ITIN,
      changedDays: [1],
      summaryChanged: false,
      note: "Manual edit",
      status: "pending",
      createdAt: new Date("2026-06-10T13:00:00Z"),
      resolvedAt: null,
      resolvedBy: null,
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ itinerary: ITIN }),
    });
    expect(res.status).toBe(201);
    expect(mockCreateSuggestion).toHaveBeenCalledWith(
      expect.objectContaining({ changedDays: [1], summaryChanged: false }),
    );
  });

  it("rejects an itinerary that fails the schema", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: { summary: "", days: [] } }),
    });
    expect(res.status).toBe(400);
    expect(mockSaveItinerary).not.toHaveBeenCalled();
  });

  it("rejects an itinerary with an oversized field (SHAN-403 bounds)", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    const oversized = {
      summary: "a".repeat(5001),
      days: [{ day: 1, title: "Day", location: null, activities: [] }],
    };
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: oversized }),
    });
    expect(res.status).toBe(400);
    expect(mockSaveItinerary).not.toHaveBeenCalled();
  });

  it("403 for non-members", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, ownerId: USER_A });
    mockIsMember.mockResolvedValue(false);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ itinerary: ITIN }),
    });
    expect(res.status).toBe(403);
  });
});

describe("PUT /itinerary with a base merges instead of overwriting (SHAN-565)", () => {
  const day = (n: number, title: string) => ({ day: n, title, location: null, activities: [] });
  const LOADED = { summary: "Trip.", days: [day(1, "One"), day(2, "Two"), day(3, "Three")] };
  // The tab edited day 3 only; days 1-2 are its stale copy.
  const EDITED = { summary: "Trip.", days: [day(1, "One"), day(2, "Two"), day(3, "Three, edited")] };
  // Meanwhile the owner changed day 2 and the summary.
  const STORED = { summary: "Trip, renamed.", days: [day(1, "One"), day(2, "Two, owner"), day(3, "Three")] };

  function runMerge() {
    mockSaveItineraryMerged.mockImplementation(async (_id: string, merge: (s: unknown) => unknown) => {
      const itinerary = merge(STORED);
      return itinerary === null ? "invalid" : { itinerary, itineraryGeneratedAt: new Date("2026-10-10T00:00:00Z") };
    });
  }

  it("owner edit applies only the days it changed onto the stored itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: STORED });
    runMerge();
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: EDITED, base: LOADED }),
    });
    expect(res.status).toBe(200);
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.itinerary.summary).toBe("Trip, renamed.");
    expect(body.itinerary.days.map((d: { title: string }) => d.title)).toEqual([
      "One",
      "Two, owner",
      "Three, edited",
    ]);
  });

  it("owner edit removing a day it loaded removes it from the stored itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: STORED });
    runMerge();
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: { ...LOADED, days: LOADED.days.slice(0, 2) }, base: LOADED }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itinerary.days.map((d: { day: number }) => d.day)).toEqual([1, 2]);
    expect(body.itinerary.days[1].title).toBe("Two, owner");
  });

  it("409 when the merge would leave no valid itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: STORED });
    mockSaveItineraryMerged.mockResolvedValue("invalid");
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: EDITED, base: LOADED }),
    });
    expect(res.status).toBe(409);
  });

  it("owner save that changes nothing from base writes nothing and keeps the stamp (SHAN-776)", async () => {
    const generatedAt = new Date("2026-09-01T08:00:00Z");
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: STORED, itineraryGeneratedAt: generatedAt });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: LOADED, base: LOADED }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.unchanged).toBe(true);
    expect(body.itineraryGeneratedAt).toBe(generatedAt.toISOString());
    // The stored itinerary, not the stale copy the tab sent.
    expect(body.itinerary.summary).toBe("Trip, renamed.");
    expect(mockSaveItineraryMerged).not.toHaveBeenCalled();
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    expect(mockListPhotos).not.toHaveBeenCalled();
  });

  it("owner save matching base still merges when nothing is stored to answer with (SHAN-776)", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: null, itineraryGeneratedAt: null });
    mockSaveItineraryMerged.mockResolvedValue("invalid");
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: LOADED, base: LOADED }),
    });
    expect(res.status).toBe(409);
    expect(mockSaveItineraryMerged).toHaveBeenCalled();
  });

  it("member suggestion records changedDays against the base, not the stored itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: STORED });
    mockIsMember.mockResolvedValue(true);
    mockCreateSuggestion.mockResolvedValue({
      id: "44444444-4444-4444-4444-444444444444",
      groupId: GROUP_ID,
      authorId: USER_B,
      authorName: "Ben",
      itinerary: EDITED,
      changedDays: [3],
      summaryChanged: false,
      note: "Manual edit",
      status: "pending",
      createdAt: new Date("2026-10-10T00:00:00Z"),
      resolvedAt: null,
      resolvedBy: null,
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ itinerary: EDITED, base: LOADED }),
    });
    expect(res.status).toBe(201);
    expect(mockSaveItineraryMerged).not.toHaveBeenCalled();
    expect(mockCreateSuggestion).toHaveBeenCalledWith(
      expect.objectContaining({ changedDays: [3], summaryChanged: false }),
    );
  });

  it("base: null counts every proposed day as changed", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: STORED });
    mockIsMember.mockResolvedValue(true);
    mockCreateSuggestion.mockResolvedValue({
      id: "44444444-4444-4444-4444-444444444444",
      groupId: GROUP_ID,
      authorId: USER_B,
      authorName: "Ben",
      itinerary: EDITED,
      changedDays: [1, 2, 3],
      summaryChanged: true,
      note: "Manual edit",
      status: "pending",
      createdAt: new Date("2026-10-10T00:00:00Z"),
      resolvedAt: null,
      resolvedBy: null,
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ itinerary: EDITED, base: null }),
    });
    expect(res.status).toBe(201);
    expect(mockCreateSuggestion).toHaveBeenCalledWith(
      expect.objectContaining({ changedDays: [1, 2, 3], summaryChanged: true }),
    );
  });

  it("rejects a base that fails the schema", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: STORED });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: EDITED, base: { summary: "", days: [] } }),
    });
    expect(res.status).toBe(400);
    expect(mockSaveItineraryMerged).not.toHaveBeenCalled();
  });
});

describe("itinerary day date + country (SHAN-277)", () => {
  it("PUT accepts days with date and country and preserves them", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date("2026-06-10T14:00:00Z") });
    const itin = {
      summary: "Dated trip.",
      days: [
        { day: 1, title: "Athens", date: "2026-07-25", location: "Athens", country: "Greece", activities: [] },
      ],
    };
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: itin }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itinerary.days[0].date).toBe("2026-07-25");
    expect(body.itinerary.days[0].country).toBe("Greece");
  });

  it("PUT rejects a malformed date", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    const itin = {
      summary: "Bad date.",
      days: [{ day: 1, title: "X", date: "07/25/2026", location: null, country: null, activities: [] }],
    };
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: itin }),
    });
    expect(res.status).toBe(400);
  });

  // SHAN-699: the regex alone let these through, and the calendar export then
  // threw (2026-13-01) or sent Google a day that does not exist (2026-02-30).
  it.each(["2026-02-30", "2026-13-01", "2026-04-31", "2026-00-10"])(
    "PUT rejects %s, which has the shape but is not a calendar date",
    async (date) => {
      mockGetGroupBySlug.mockResolvedValue(groupRow);
      const itin = {
        summary: "Impossible date.",
        days: [{ day: 1, title: "X", date, location: null, country: null, activities: [] }],
      };
      const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
        body: JSON.stringify({ itinerary: itin }),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.details[0].path).toBe("itinerary.days.0.date");
      expect(mockSaveItinerary).not.toHaveBeenCalled();
      expect(mockSaveItineraryMerged).not.toHaveBeenCalled();
    },
  );

  it("PUT accepts a leap day in a leap year", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date() });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({
        itinerary: { summary: "Leap.", days: [{ day: 1, title: "X", date: "2028-02-29", location: null, activities: [] }] },
      }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).itinerary.days[0].date).toBe("2028-02-29");
  });

  // SHAN-707: the merge keys days by number, so the second "day 3" was dropped.
  it.each([{ base: undefined }, { base: null }])("PUT rejects a repeated day number (base %o)", async ({ base }) => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    const day = (n: number, title: string) => ({ day: n, title, location: null, activities: [] });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({
        itinerary: { summary: "Twice.", days: [day(1, "A"), day(3, "Rome"), day(3, "Florence")] },
        ...(base === undefined ? {} : { base }),
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.details[0].path).toBe("itinerary.days.2.day");
    expect(body.details[0].message).toBe("Day 3 appears more than once");
    expect(mockSaveItinerary).not.toHaveBeenCalled();
    expect(mockSaveItineraryMerged).not.toHaveBeenCalled();
  });

  // SHAN-707: photos and notes keep the day number in int4 columns.
  it("PUT rejects a day number past int4", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({
        itinerary: { summary: "Far.", days: [{ day: 2147483648, title: "X", location: null, activities: [] }] },
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).details[0].path).toBe("itinerary.days.0.day");
    expect(mockSaveItinerary).not.toHaveBeenCalled();
  });

  it("legacy itineraries without date/country still validate (defaults null)", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date() });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ itinerary: { summary: "Legacy.", days: [{ day: 1, title: "X", location: null, activities: [] }] } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itinerary.days[0].date).toBeNull();
    expect(body.itinerary.days[0].country).toBeNull();
  });
});

describe("POST /api/trip-groups/:slug/itinerary/export-calendar (SHAN-278)", () => {
  const DATED_ITIN = {
    summary: "Dated trip.",
    days: [
      { day: 1, title: "Athens", date: "2026-07-25", location: "Athens", country: "Greece",
        activities: [{ time: "09:00", title: "Acropolis", notes: null }] },
      { day: 2, title: "Floating day", date: null, location: null, country: null, activities: [] },
    ],
  };

  it("409 calendar_not_connected when the user has no connection", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: DATED_ITIN });
    mockGetAccessTokenForUser.mockResolvedValue(null);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/export-calendar`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("calendar_not_connected");
  });

  it("400 when there is no itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: null });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/export-calendar`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(400);
  });

  it("wipes the previous export then inserts; reports skipped undated days", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: DATED_ITIN });
    mockGetAccessTokenForUser.mockResolvedValue("at-123");
    mockDeletePreviousExport.mockResolvedValue(3);
    mockInsertEvents.mockImplementation(async (_t: string, evs: unknown[]) => evs.length);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/export-calendar`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // day 1: one timed event + one all-day anchor = 2 events; day 2 skipped
    expect(body.created).toBe(2);
    expect(body.deletedPrevious).toBe(3);
    expect(body.skippedDays).toEqual([2]);
    expect(mockDeletePreviousExport).toHaveBeenCalledWith("at-123", GROUP_ID);
  });

  it("502 when Google rejects the insert", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, itinerary: DATED_ITIN });
    mockGetAccessTokenForUser.mockResolvedValue("at-123");
    mockDeletePreviousExport.mockResolvedValue(0);
    mockInsertEvents.mockRejectedValue(new Error("Calendar insert failed after 1 events: 403"));
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/export-calendar`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(502);
  });
});

describe("unsplash-fill dedupes by location (SHAN-279)", () => {
  it("fetches one photo per distinct location, not per day", async () => {
    mockGetGroupBySlug.mockResolvedValue({
      ...groupRow,
      itinerary: {
        summary: "Trip",
        days: [
          { day: 1, title: "A", date: null, location: "Greece", country: "Greece", activities: [] },
          { day: 2, title: "B", date: null, location: "Greece", country: "Greece", activities: [] },
          { day: 3, title: "C", date: null, location: "Italy", country: "Italy", activities: [] },
        ],
      },
      itineraryGeneratedAt: new Date(),
    });
    mockListPhotos.mockResolvedValue([]);
    mockSearchUnsplashPhoto.mockResolvedValue({ url: "https://images.unsplash.com/x", attribution: "Photo by Z on Unsplash" });
    mockInsertUnsplashPhoto.mockImplementation(async (i: any) => ({
      id: "99999999-9999-9999-9999-999999999999", groupId: i.groupId, day: i.day, uploaderId: null,
      source: "unsplash", mimeType: null, byteSize: null, externalUrl: i.externalUrl,
      attribution: i.attribution, createdAt: new Date(),
    }));
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary/photos/unsplash-fill`, {
      method: "POST",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    // 3 days but only 2 distinct locations -> 2 searches, 2 inserts
    expect(mockSearchUnsplashPhoto).toHaveBeenCalledTimes(2);
    expect(mockSearchUnsplashPhoto).toHaveBeenNthCalledWith(1, "Greece");
    expect(mockSearchUnsplashPhoto).toHaveBeenNthCalledWith(2, "Italy");
    const body = await res.json();
    expect(body.photos).toHaveLength(2);
  });
});

describe("auto photo fill on itinerary writes (SHAN-280)", () => {
  it("owner PUT triggers a best-effort location fill", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date() });
    mockListPhotos.mockResolvedValue([]);
    mockSearchUnsplashPhoto.mockResolvedValue({ url: "https://images.unsplash.com/athens", attribution: "Photo by A on Unsplash" });
    mockInsertUnsplashPhoto.mockResolvedValue({
      id: "99999999-9999-9999-9999-999999999999", groupId: GROUP_ID, day: 1, uploaderId: null,
      source: "unsplash", mimeType: null, byteSize: null,
      externalUrl: "https://images.unsplash.com/athens", attribution: "Photo by A on Unsplash", createdAt: new Date(),
    });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({
        itinerary: {
          summary: "T",
          days: [{ day: 1, title: "Athens", date: null, location: "Athens", country: "Greece", activities: [] }],
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(mockSearchUnsplashPhoto).toHaveBeenCalledWith("Athens");
    expect(mockInsertUnsplashPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: GROUP_ID, day: 1 }),
    );
  });

  it("fill failure never breaks the write", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date() });
    mockListPhotos.mockRejectedValue(new Error("db hiccup"));
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({
        itinerary: {
          summary: "T",
          days: [{ day: 1, title: "Athens", date: null, location: "Athens", country: null, activities: [] }],
        },
      }),
    });
    expect(res.status).toBe(200);
  });
});

describe("day meals (SHAN-282)", () => {
  it("PUT accepts meal places and legacy days default them to null", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockSaveItinerary.mockResolvedValue({ itineraryGeneratedAt: new Date() });
    mockListPhotos.mockResolvedValue([]);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({
        itinerary: {
          summary: "Meals trip.",
          days: [
            { day: 1, title: "Athens", date: null, location: "Athens", country: "Greece",
              meals: { lunch: "Ta Karamanlidika tou Fani" }, activities: [] },
            { day: 2, title: "Legacy day", date: null, location: null, country: null, activities: [] },
          ],
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itinerary.days[0].meals).toEqual({
      breakfast: null,
      lunch: "Ta Karamanlidika tou Fani",
      dinner: null,
    });
    expect(body.itinerary.days[1].meals).toEqual({ breakfast: null, lunch: null, dinner: null });
  });
});

describe("notes + sections (SHAN-283)", () => {
  const NOTE_ID = "aaaa1111-1111-1111-1111-111111111111";
  const SECTION_ID = "bbbb2222-2222-2222-2222-222222222222";
  const noteRow = {
    id: NOTE_ID, groupId: GROUP_ID, authorId: USER_B, authorName: "Ben",
    anchorType: "activity", anchorDay: 1, anchorActivity: "Acropolis Museum",
    body: "this restaurant costs 40$ per person", createdAt: new Date("2026-06-10T15:00:00Z"),
  };
  const sectionRow = {
    id: SECTION_ID, groupId: GROUP_ID, createdBy: USER_B, title: "Remember to bring",
    kind: "todo", items: [{ id: "i1", text: "sunscreen", done: false, addedBy: "Ben" }],
    createdAt: new Date("2026-06-10T15:00:00Z"), updatedAt: new Date("2026-06-10T15:00:00Z"),
  };

  it("member creates an activity-anchored note", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockCreateNote.mockResolvedValue(noteRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ anchorType: "activity", anchorDay: 1, anchorActivity: "Acropolis Museum", body: "this restaurant costs 40$ per person" }),
    });
    expect(res.status).toBe(201);
    expect(mockCreateNote).toHaveBeenCalledWith(
      expect.objectContaining({ anchorType: "activity", anchorDay: 1, anchorActivity: "Acropolis Museum" }),
    );
  });

  it("activity note without anchorActivity is 400; day note without anchorDay is 400", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    const r1 = await app.request(`/api/trip-groups/${SLUG}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ anchorType: "activity", anchorDay: 1, body: "x" }),
    });
    expect(r1.status).toBe(400);
    const r2 = await app.request(`/api/trip-groups/${SLUG}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ anchorType: "day", body: "x" }),
    });
    expect(r2.status).toBe(400);
  });

  it("anchorDay past int4 is 400 and never reaches the repo; int4 max is accepted (SHAN-696)", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockCreateNote.mockResolvedValue(noteRow);
    for (const anchorDay of [2147483648, 3000000000]) {
      const res = await app.request(`/api/trip-groups/${SLUG}/notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
        body: JSON.stringify({ anchorType: "day", anchorDay, body: "x" }),
      });
      expect(res.status).toBe(400);
    }
    expect(mockCreateNote).not.toHaveBeenCalled();
    const ok = await app.request(`/api/trip-groups/${SLUG}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ anchorType: "day", anchorDay: 2147483647, body: "x" }),
    });
    expect(ok.status).toBe(201);
    expect(mockCreateNote).toHaveBeenCalledWith(expect.objectContaining({ anchorDay: 2147483647 }));
  });

  it("note delete allowed for author and owner, not others", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, ownerId: USER_A });
    mockGetNoteById.mockResolvedValue(noteRow); // authored by USER_B
    mockDeleteNoteById.mockResolvedValue(true);
    const asAuthor = await app.request(`/api/trip-groups/${SLUG}/notes/${NOTE_ID}`, {
      method: "DELETE", headers: { "X-Test-User": USER_B },
    });
    expect(asAuthor.status).toBe(204);
    const asOwner = await app.request(`/api/trip-groups/${SLUG}/notes/${NOTE_ID}`, {
      method: "DELETE", headers: { "X-Test-User": USER_A },
    });
    expect(asOwner.status).toBe(204);
    const STRANGER = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const asStranger = await app.request(`/api/trip-groups/${SLUG}/notes/${NOTE_ID}`, {
      method: "DELETE", headers: { "X-Test-User": STRANGER },
    });
    expect(asStranger.status).toBe(403);
  });

  it("any member can create a section and update its items", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockCreateSection.mockResolvedValue(sectionRow);
    const create = await app.request(`/api/trip-groups/${SLUG}/sections`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ title: "Remember to bring" }),
    });
    expect(create.status).toBe(201);

    mockGetSectionById.mockResolvedValue(sectionRow);
    mockUpdateSection.mockResolvedValue({
      ...sectionRow,
      items: [...sectionRow.items, { id: "i2", text: "adapter", done: false, addedBy: "Shane" }],
    });
    const update = await app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ items: [...sectionRow.items, { id: "i2", text: "adapter", done: false, addedBy: "Shane" }] }),
    });
    expect(update.status).toBe(200);
    const body = await update.json();
    expect(body.section.items).toHaveLength(2);
  });

  it("section delete is creator-or-owner only", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, ownerId: USER_A });
    mockGetSectionById.mockResolvedValue(sectionRow); // created by USER_B
    mockDeleteSectionById.mockResolvedValue(true);
    const STRANGER = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const asStranger = await app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "DELETE", headers: { "X-Test-User": STRANGER },
    });
    expect(asStranger.status).toBe(403);
    const asCreator = await app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "DELETE", headers: { "X-Test-User": USER_B },
    });
    expect(asCreator.status).toBe(204);
  });

  // SHAN-427: whitespace-only collaborative text must be rejected (or trimmed),
  // never persisted as a blank note/title/to-do row.
  it("rejects a whitespace-only note body with 400 (was silently stored empty)", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    const res = await app.request(`/api/trip-groups/${SLUG}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ anchorType: "group", body: "   " }),
    });
    expect(res.status).toBe(400);
    expect(mockCreateNote).not.toHaveBeenCalled();
  });

  it("stores a padded note body trimmed", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockCreateNote.mockResolvedValue(noteRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ anchorType: "group", body: "  hi there  " }),
    });
    expect(res.status).toBe(201);
    expect(mockCreateNote).toHaveBeenCalledWith(
      expect.objectContaining({ body: "hi there" }),
    );
  });

  it("rejects an activity note whose anchorActivity is whitespace-only", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    const res = await app.request(`/api/trip-groups/${SLUG}/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ anchorType: "activity", anchorDay: 1, anchorActivity: "   ", body: "x" }),
    });
    expect(res.status).toBe(400);
    expect(mockCreateNote).not.toHaveBeenCalled();
  });

  it("rejects a whitespace-only section title with 400", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    const res = await app.request(`/api/trip-groups/${SLUG}/sections`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_B },
      body: JSON.stringify({ title: "   " }),
    });
    expect(res.status).toBe(400);
    expect(mockCreateSection).not.toHaveBeenCalled();
  });

  it("rejects a whitespace-only to-do item text on section update (was stored verbatim)", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockGetSectionById.mockResolvedValue(sectionRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ items: [{ id: "i1", text: "   ", done: false, addedBy: "Ben" }] }),
    });
    expect(res.status).toBe(400);
    expect(mockUpdateSection).not.toHaveBeenCalled();
  });

  it("trims item text on section update", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockGetSectionById.mockResolvedValue(sectionRow);
    mockUpdateSection.mockResolvedValue(sectionRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ items: [{ id: "i1", text: "  adapter  ", done: false, addedBy: "   " }] }),
    });
    expect(res.status).toBe(200);
    expect(mockUpdateSection).toHaveBeenCalledWith(
      SECTION_ID,
      expect.objectContaining({
        items: [expect.objectContaining({ text: "adapter" })],
      }),
    );
  });

  // SHAN-743: addedBy used to be stored as sent, so a member could sign an
  // item with anyone's name, or re-sign an item someone else added.
  it("a full items list keeps each stored item's addedBy and signs new ones with the caller", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockGetSectionById.mockResolvedValue(sectionRow); // i1 added by Ben
    mockGetUserName.mockResolvedValue("Shane");
    mockUpdateSection.mockResolvedValue(sectionRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({
        items: [
          { id: "i1", text: "sunscreen", done: false, addedBy: "Shane" },
          { id: "i2", text: "adapter", done: false, addedBy: "Ben" },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(mockGetUserName).toHaveBeenCalledWith(USER_A);
    expect(mockUpdateSection).toHaveBeenCalledWith(SECTION_ID, {
      title: undefined,
      items: [
        { id: "i1", text: "sunscreen", done: false, addedBy: "Ben" },
        { id: "i2", text: "adapter", done: false, addedBy: "Shane" },
      ],
    });
  });

  it("a title-only update does not look the caller up", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockGetSectionById.mockResolvedValue(sectionRow);
    mockUpdateSection.mockResolvedValue(sectionRow);
    const res = await app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A },
      body: JSON.stringify({ title: "Packing" }),
    });
    expect(res.status).toBe(200);
    expect(mockGetUserName).not.toHaveBeenCalled();
    expect(mockUpdateSection).toHaveBeenCalledWith(SECTION_ID, { title: "Packing", items: undefined });
  });
});

describe("PUT /sections/:sectionId item deltas (SHAN-557)", () => {
  const SECTION_ID = "bbbb2222-2222-2222-2222-222222222222";
  const sectionRow = {
    id: SECTION_ID, groupId: GROUP_ID, createdBy: USER_B, title: "Remember to bring",
    kind: "todo", items: [{ id: "i1", text: "passport", done: true, addedBy: "Ava" }],
    createdAt: new Date("2026-06-10T15:00:00Z"), updatedAt: new Date("2026-06-10T15:00:00Z"),
  };
  const put = (body: unknown, user = USER_A) =>
    app.request(`/api/trip-groups/${SLUG}/sections/${SECTION_ID}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Test-User": user },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockIsMember.mockResolvedValue(true);
    mockGetSectionById.mockResolvedValue(sectionRow);
    mockGetUserName.mockResolvedValue("Shane");
  });

  it("routes deltas to the locked merge, never the full-list overwrite", async () => {
    const merged = {
      ...sectionRow,
      items: [...sectionRow.items, { id: "i2", text: "charger", done: false, addedBy: "Shane" }],
    };
    mockApplySectionItemDelta.mockResolvedValue(merged);
    // Sent signed "Ava"; stored signed by the caller (SHAN-743).
    const res = await put({ addItems: [{ id: "i2", text: "  charger ", done: false, addedBy: "Ava" }] });
    expect(res.status).toBe(200);
    expect(mockApplySectionItemDelta).toHaveBeenCalledWith(
      SECTION_ID,
      { addItems: [{ id: "i2", text: "charger", done: false, addedBy: "Shane" }] },
      undefined,
    );
    expect(mockUpdateSection).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.section.items).toEqual([
      { id: "i1", text: "passport", done: true, addedBy: "Ava" },
      { id: "i2", text: "charger", done: false, addedBy: "Shane" },
    ]);
  });

  it("an added item that reuses a stored id keeps the stored addedBy (SHAN-743)", async () => {
    mockApplySectionItemDelta.mockResolvedValue(sectionRow);
    const res = await put({ addItems: [{ id: "i1", text: "passport", done: false, addedBy: "Shane" }] });
    expect(res.status).toBe(200);
    expect(mockApplySectionItemDelta).toHaveBeenCalledWith(
      SECTION_ID,
      { addItems: [{ id: "i1", text: "passport", done: false, addedBy: "Ava" }] },
      undefined,
    );
  });

  it("signs an item sent without addedBy with the caller (SHAN-743)", async () => {
    mockApplySectionItemDelta.mockResolvedValue(sectionRow);
    await put({ addItems: [{ id: "i3", text: "tickets", done: false }] });
    expect(mockApplySectionItemDelta).toHaveBeenCalledWith(
      SECTION_ID,
      { addItems: [{ id: "i3", text: "tickets", done: false, addedBy: "Shane" }] },
      undefined,
    );
  });

  it("passes a title alongside a delta through to the same write", async () => {
    mockApplySectionItemDelta.mockResolvedValue(sectionRow);
    const res = await put({ title: " Packing ", setItemsDone: [{ id: "i1", done: false }] });
    expect(res.status).toBe(200);
    expect(mockApplySectionItemDelta).toHaveBeenCalledWith(
      SECTION_ID,
      { setItemsDone: [{ id: "i1", done: false }] },
      "Packing",
    );
  });

  it("400s when a body mixes the full items list with a delta", async () => {
    const res = await put({ items: [], removeItemIds: ["i1"] });
    expect(res.status).toBe(400);
    expect(mockApplySectionItemDelta).not.toHaveBeenCalled();
    expect(mockUpdateSection).not.toHaveBeenCalled();
  });

  it("400s when the merge would pass the 200-item cap", async () => {
    mockApplySectionItemDelta.mockResolvedValue("too_many");
    const res = await put({ addItems: [{ id: "i9", text: "one more", done: false }] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/200/);
  });

  it("404s when the section vanished between the check and the lock", async () => {
    mockApplySectionItemDelta.mockResolvedValue(null);
    const res = await put({ removeItemIds: ["i1"] });
    expect(res.status).toBe(404);
  });

  it("rejects a whitespace-only added item like the full-list path does", async () => {
    const res = await put({ addItems: [{ id: "i2", text: "   ", done: false }] });
    expect(res.status).toBe(400);
    expect(mockApplySectionItemDelta).not.toHaveBeenCalled();
  });

  it("non-members cannot send deltas", async () => {
    mockIsMember.mockResolvedValue(false);
    const res = await put({ removeItemIds: ["i1"] }, "cccccccc-cccc-cccc-cccc-cccccccccccc");
    expect(res.status).toBe(403);
    expect(mockApplySectionItemDelta).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/trip-groups/:slug/itinerary (SHAN-286 reset)", () => {
  it("owner resets the itinerary", async () => {
    mockGetGroupBySlug.mockResolvedValue(groupRow);
    mockClearItinerary.mockResolvedValue(undefined);
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_A },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itinerary).toBeNull();
    expect(mockClearItinerary).toHaveBeenCalledWith(GROUP_ID);
  });

  it("403 for non-owners", async () => {
    mockGetGroupBySlug.mockResolvedValue({ ...groupRow, ownerId: USER_A });
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_B },
    });
    expect(res.status).toBe(403);
    expect(mockClearItinerary).not.toHaveBeenCalled();
  });
});

describe("PATs are rejected (SHAN-567)", () => {
  const ALL_SCOPES = "entries:write,suggestions:write,comments:write,reactions:write,knowledge:write,practice:write,trips:write,humor:write";

  it("403s a PAT on create, whatever its scopes", async () => {
    const res = await app.request("/api/trip-groups", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Test-User": USER_A, "X-Test-Scopes": ALL_SCOPES },
      body: JSON.stringify({ title: "Tokyo 2026" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Trip groups requires a browser session, not a PAT" });
    expect(mockCreateTripGroup).not.toHaveBeenCalled();
  });

  it("403s a PAT on reads too", async () => {
    const res = await app.request(`/api/trip-groups/${SLUG}`, {
      headers: { "X-Test-User": USER_A, "X-Test-Scopes": "reactions:write" },
    });
    expect(res.status).toBe(403);
    expect(mockGetGroupDetail).not.toHaveBeenCalled();
  });

  it("403s a PAT clearing an itinerary before any membership lookup", async () => {
    const res = await app.request(`/api/trip-groups/${SLUG}/itinerary`, {
      method: "DELETE",
      headers: { "X-Test-User": USER_A, "X-Test-Scopes": "reactions:write" },
    });
    expect(res.status).toBe(403);
    expect(mockGetGroupBySlug).not.toHaveBeenCalled();
    expect(mockClearItinerary).not.toHaveBeenCalled();
  });

  it("lets a browser session (no scopes) through", async () => {
    mockListGroupsForUser.mockResolvedValue([]);
    const res = await app.request("/api/trip-groups", { headers: { "X-Test-User": USER_A } });
    expect(res.status).toBe(200);
  });

  it("keeps the raw photo route public for an <img> with no auth", async () => {
    mockGetPhotoBytes.mockResolvedValue(null);
    const res = await app.request(
      `/api/trip-groups/${SLUG}/itinerary/photos/33333333-3333-3333-3333-333333333333/raw`,
    );
    expect(res.status).toBe(404);
  });
});
