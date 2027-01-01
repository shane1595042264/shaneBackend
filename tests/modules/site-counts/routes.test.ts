// Numbers for the owner only, and nothing but numbers and dates.
import { it, expect, vi, beforeEach } from "vitest";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/db/client", () => ({ db: { execute } }));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: async (id: string) => id === "owner" }));
vi.mock("@/modules/auth/middleware", () => ({
  requireAuth: async (c: any, next: any) => {
    const u = c.req.header("X-Test-User");
    if (!u) return c.json({ error: "auth" }, 401);
    c.set("userId", u);
    await next();
  },
}));

vi.mock("@/modules/shared/stored-by-others", () => ({
  storedByOthers: async () => ({ total: 3 * 1024 * 1024, byAccount: new Map([["ava", 2 * 1024 * 1024], ["ben", 1024 * 1024]]) }),
}));

import { siteCountsRoutes } from "@/modules/site-counts/routes";

const get = (user?: string) => siteCountsRoutes.request("/", { headers: user ? { "X-Test-User": user } : {} });

beforeEach(() => {
  execute.mockReset().mockResolvedValue({
    rows: [{
      accounts: 3, trip_groups: 2, trip_groups_with_others: 1, members_there: 3, others_syncing: 2, newest_joined: "2026-11-02 09:00:00+00", others_with_bank_link: 0,
      tokens_active: 2, tokens_revoked: 1, oldest: "2026-05-01 10:00:00+00", newest: new Date("2026-12-01T10:00:00Z"),
      email: "leak@example.test",
    }],
  });
});

it("refuses everyone but the owner before reading anything", async () => {
  expect((await get()).status).toBe(401);
  expect((await get("ava")).status).toBe(403);
  expect(execute).not.toHaveBeenCalled();
});

it("answers the owner with the listed numbers and nothing else", async () => {
  expect(await (await get("owner")).json()).toEqual({
    accounts: 3,
    tripGroups: 2,
    tripGroupsWithOtherMembers: 1,
    membersOfThoseGroups: 3,
    newestOtherMemberJoined: "2026-11-02",
    otherAccountsWithBlitzSync: 2,
    storedByOtherAccountsMB: { total: 3, mostByOneAccount: 2 },
    otherAccountsWithBankLink: 0,
    ownerAccessTokens: { active: 2, revoked: 1, oldestActiveCreated: "2026-05-01", newestActiveCreated: "2026-12-01" },
  });
});
