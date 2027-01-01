import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { oauthAuthCodes, oauthClients } from "@/db/schema";

export interface OAuthClientRow {
  id: string;
  clientName: string | null;
  redirectUris: string[];
  secretHash: string | null;
  createdAt: Date;
}

export async function createClient(input: {
  clientName: string | null;
  redirectUris: string[];
  secretHash: string | null;
}): Promise<OAuthClientRow> {
  const [row] = await db.insert(oauthClients).values(input).returning();
  return row as OAuthClientRow;
}

export const countClients = (): Promise<number> => db.$count(oauthClients);

export async function getClient(id: string): Promise<OAuthClientRow | null> {
  const [row] = await db.select().from(oauthClients).where(eq(oauthClients.id, id)).limit(1);
  return (row as OAuthClientRow | undefined) ?? null;
}

export async function createAuthCode(input: {
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string | null;
  expiresAt: Date;
}): Promise<void> {
  await db.insert(oauthAuthCodes).values(input);
  // Codes live five minutes; sweep day-old ones while we are here so the
  // table never grows past a handful of rows.
  await db.delete(oauthAuthCodes).where(lt(oauthAuthCodes.expiresAt, sql`now() - interval '1 day'`));
}

export interface AuthCodeRow {
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string | null;
  expiresAt: Date;
  usedAt: Date | null;
}

/**
 * Spend a code: marks it used and returns it, in one UPDATE, only if it is
 * unused and unexpired. A second spend (a replay, or two racing token
 * requests) gets null, so a code yields at most one token.
 */
export async function consumeAuthCode(codeHash: string): Promise<AuthCodeRow | null> {
  const [row] = await db
    .update(oauthAuthCodes)
    .set({ usedAt: sql`now()` })
    .where(
      and(
        eq(oauthAuthCodes.codeHash, codeHash),
        isNull(oauthAuthCodes.usedAt),
        gt(oauthAuthCodes.expiresAt, sql`now()`),
      ),
    )
    .returning();
  return (row as AuthCodeRow | undefined) ?? null;
}
