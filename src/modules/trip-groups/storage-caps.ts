// How many trip groups and photos an account other than the site's owner may
// have. How much space they take is shared/storage-cap.ts, for the whole site.
import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { isSiteOwner } from "@/modules/courses/repo";
import { inTurn } from "@/modules/shared/storage-cap";

export const MAX_GROUPS_PER_ACCOUNT = 10;
export const MAX_PHOTOS_PER_ACCOUNT = 20;

async function countOf(query: ReturnType<typeof sql>): Promise<number> {
  const { rows } = await db.execute(query);
  return Number((rows[0] as { n: number }).n);
}

/** Saves a new group, unless this account already made its share. */
export async function createWithinCap<T>(userId: string, save: () => Promise<T>): Promise<T> {
  if (await isSiteOwner(userId)) return save();
  return inTurn(async () => {
    const made = await countOf(sql`SELECT count(*)::int AS n FROM trip_groups WHERE owner_id = ${userId}`);
    if (made >= MAX_GROUPS_PER_ACCOUNT) {
      throw new HTTPException(403, { message: `You can create up to ${MAX_GROUPS_PER_ACCOUNT} trip groups.` });
    }
    return save();
  });
}

/** Saves a photo, unless this account already keeps its share. */
export async function uploadWithinCap<T>(userId: string, save: () => Promise<T>): Promise<T> {
  if (await isSiteOwner(userId)) return save();
  return inTurn(async () => {
    const held = await countOf(
      sql`SELECT count(*)::int AS n FROM trip_group_photos WHERE uploader_id = ${userId} AND source = 'user'`,
    );
    if (held >= MAX_PHOTOS_PER_ACCOUNT) {
      throw new HTTPException(403, {
        message: `You can keep up to ${MAX_PHOTOS_PER_ACCOUNT} trip photos. Delete one to add another.`,
      });
    }
    return save();
  });
}
