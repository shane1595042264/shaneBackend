// GET /api/site-counts: how many accounts, groups and bank links there are, for
// the site's owner. Numbers and dates only: no name, title, address or token
// belongs in this answer, because the owner's agents read it.
import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { requireAuth, type AuthVars } from "@/modules/auth/middleware";
import { storedByOthers } from "@/modules/shared/stored-by-others";
import { requireSiteOwner } from "@/modules/auth/site-owner";

export const siteCountsRoutes = new Hono<{ Variables: AuthVars }>();

siteCountsRoutes.get("/", requireAuth, requireSiteOwner, async (c) => {
  const owner = c.get("userId");
  const { rows } = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM users) AS accounts,
      (SELECT count(*)::int FROM trip_groups) AS trip_groups,
      (SELECT count(*)::int FROM trip_groups g WHERE EXISTS (
        SELECT 1 FROM trip_group_members m WHERE m.group_id = g.id AND m.user_id <> g.owner_id
      )) AS trip_groups_with_others,
      (SELECT count(*)::int FROM trip_group_members a WHERE EXISTS (
        SELECT 1 FROM trip_groups g JOIN trip_group_members m ON m.group_id = g.id AND m.user_id <> g.owner_id
        WHERE g.id = a.group_id
      )) AS members_there,
      (SELECT max(m.joined_at) FROM trip_group_members m JOIN trip_groups g ON g.id = m.group_id
        WHERE m.user_id <> g.owner_id) AS newest_joined,
      (SELECT count(DISTINCT user_id)::int FROM rng_plaid_tokens WHERE user_id <> ${owner}) AS others_with_bank_link,
      (SELECT count(*)::int FROM blitz_sync_accounts WHERE user_id <> ${owner}) AS others_syncing,
      (SELECT count(*)::int FROM api_tokens WHERE user_id = ${owner} AND revoked_at IS NULL) AS tokens_active,
      (SELECT count(*)::int FROM api_tokens WHERE user_id = ${owner} AND revoked_at IS NOT NULL) AS tokens_revoked,
      (SELECT min(created_at) FROM api_tokens WHERE user_id = ${owner} AND revoked_at IS NULL) AS oldest,
      (SELECT max(created_at) FROM api_tokens WHERE user_id = ${owner} AND revoked_at IS NULL) AS newest`);
  const r = rows[0] as Record<string, number> & {
    oldest: string | Date | null;
    newest: string | Date | null;
    newest_joined: string | Date | null;
  };
  const stored = await storedByOthers();
  const mb = (bytes: number) => Math.round(bytes / 1024 / 102.4) / 10;
  const date = (v: string | Date | null) => (v ? new Date(v).toISOString().slice(0, 10) : null);
  c.header("Cache-Control", "no-store");
  return c.json({
    accounts: r.accounts,
    tripGroups: r.trip_groups,
    tripGroupsWithOtherMembers: r.trip_groups_with_others,
    membersOfThoseGroups: r.members_there,
    newestOtherMemberJoined: date(r.newest_joined),
    otherAccountsWithBankLink: r.others_with_bank_link,
    otherAccountsWithBlitzSync: r.others_syncing,
    storedByOtherAccountsMB: { total: mb(stored.total), mostByOneAccount: mb(Math.max(0, ...stored.byAccount.values())) },
    ownerAccessTokens: {
      active: r.tokens_active,
      revoked: r.tokens_revoked,
      oldestActiveCreated: date(r.oldest),
      newestActiveCreated: date(r.newest),
    },
  });
});
