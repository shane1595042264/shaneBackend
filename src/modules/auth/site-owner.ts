// src/modules/auth/site-owner.ts
//
// The gate on everything that puts words on a public page under the site's
// name. Sign-in with Google is open to anyone, so requireAuth alone only says
// "a real Google account": before this, any stranger could publish a blog
// post, a card, a game or a trip on shanejli.com.
//
// Comments and reactions do not take it: they are open to every signed-in
// reader by design and show under the reader's own name.
import { createMiddleware } from "hono/factory";
import type { AuthVars } from "@/modules/auth/middleware";
import { isSiteOwner } from "@/modules/courses/repo";

export const OWNER_ONLY = {
  error: "Only the site's owner can publish here",
  code: "site_owner_required",
} as const;

/**
 * Mount after requireAuth/optionalAuth and requireScope. Unlike requireAdmin,
 * a PAT passes when the account behind it is the owner's: the owner's agents
 * publish for the owner.
 */
export const requireSiteOwner = createMiddleware<{ Variables: AuthVars }>(async (c, next) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "Authentication required" }, 401);
  if (!(await isSiteOwner(userId))) return c.json(OWNER_ONLY, 403);
  await next();
});
