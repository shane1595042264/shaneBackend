// How much accounts other than the site's owner may put in trip groups. Sign-in
// is open to any Google account, and a photo is 5 MB in the database.
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { isSiteOwner } from "@/modules/courses/repo";
import { ownerEmail } from "@/modules/journal/access-repo";

export const MAX_GROUPS_PER_ACCOUNT = 10;
export const MAX_PHOTOS_PER_ACCOUNT = 20;
/** Photos and text, every account but the owner's together. */
export const MAX_STRANGERS_BYTES = 200 * 1024 * 1024;

const FULL = "Trip groups are out of space for now. Ask the site's owner.";

/** Bytes held by everyone but the owner. 200 a row stands in for row and index overhead. */
async function strangersBytes(): Promise<number> {
  const { rows } = await db.execute(sql`
    WITH owner AS (SELECT id FROM users WHERE lower(trim(email)) = ${ownerEmail()})
    SELECT (
      (SELECT coalesce(sum(coalesce(byte_size, 0) + 200), 0) FROM trip_group_photos
        WHERE source = 'user' AND (uploader_id IS NULL OR uploader_id NOT IN (SELECT id FROM owner)))
    + (SELECT coalesce(sum(coalesce(pg_column_size(itinerary), 0) + pg_column_size(title) + 200), 0) FROM trip_groups
        WHERE owner_id NOT IN (SELECT id FROM owner))
    + (SELECT coalesce(sum(pg_column_size(itinerary) + 200), 0) FROM trip_itinerary_suggestions
        WHERE author_id NOT IN (SELECT id FROM owner))
    + (SELECT coalesce(sum(pg_column_size(body) + 200), 0) FROM trip_ideas
        WHERE author_id NOT IN (SELECT id FROM owner))
    + (SELECT coalesce(sum(pg_column_size(body) + 200), 0) FROM trip_group_notes
        WHERE author_id NOT IN (SELECT id FROM owner))
    + (SELECT coalesce(sum(pg_column_size(items) + pg_column_size(title) + 200), 0) FROM trip_group_sections
        WHERE created_by NOT IN (SELECT id FROM owner))
    )::float8 AS bytes`);
  return Number((rows[0] as { bytes: number }).bytes);
}

async function countOf(query: ReturnType<typeof sql>): Promise<number> {
  const { rows } = await db.execute(query);
  return Number((rows[0] as { n: number }).n);
}

// One container, so a queue in this process is enough to keep a burst of
// uploads from all reading the same count before any of them is saved.
let tail: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn, fn);
  tail = run.catch(() => {});
  return run;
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

/** Saves a photo, unless the account or everyone together is at the limit. */
export async function uploadWithinCap<T>(userId: string, bytes: number, save: () => Promise<T>): Promise<T> {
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
    if ((await strangersBytes()) + bytes > MAX_STRANGERS_BYTES) throw new HTTPException(507, { message: FULL });
    return save();
  });
}

const tooLarge = (c: Parameters<MiddlewareHandler>[0]) => c.json({ error: "That is too large to save" }, 413);
const photoBody = bodyLimit({ maxSize: 6 * 1024 * 1024, onError: tooLarge });
const MAX_TEXT_BYTES = 512 * 1024;

/**
 * On every trip-group write by anyone but the owner: a bounded body, and
 * nothing new once everyone's share is full. Deleting, joining and turning a
 * suggestion down store nothing worth counting, so they always work.
 */
export const strangersStorageCap: MiddlewareHandler = async (c, next) => {
  if (!["POST", "PUT", "PATCH"].includes(c.req.method) || /\/(join|reject)$/.test(c.req.path)) return next();
  if (await isSiteOwner(c.get("userId"))) return next();
  if ((await strangersBytes()) >= MAX_STRANGERS_BYTES) return c.json({ error: FULL }, 507);
  if ((c.req.header("Content-Type") ?? "").includes("multipart/form-data")) return photoBody(c, next);
  // app.ts (rejectNul) has read a JSON body already, so bodyLimit cannot; hono kept the text.
  if (Buffer.byteLength(await c.req.text()) > MAX_TEXT_BYTES) return tooLarge(c);
  return next();
};
