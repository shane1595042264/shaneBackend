import { createHash } from "node:crypto";
import { and, asc, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { trips, users } from "@/db/schema";
import { keysetBefore, parseKeysetCursor } from "@/modules/shared/keyset";
import { generateUniqueSlug } from "./slug";

export interface TripListItem {
  id: string;
  slug: string;
  title: string | null;
  ownerId: string | null;
  ownerName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TripFull extends TripListItem {
  html: string;
  sourceFilename: string | null;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

/**
 * SHAN-750: an upload is read-then-write three times over (duplicate check,
 * slug probe, insert), so two overlapping POSTs both read "no duplicate" and
 * "slug free" under READ COMMITTED. The loser's insert then hit the slug
 * unique key as a bare 500, or, with distinct slugs, a repeat upload got past
 * SHAN-514. Running the whole upload inside this transaction-scoped advisory
 * lock makes the waiter's reads see the first upload committed. The slug
 * namespace is global, so the key is too; uploads are rare enough that
 * serializing all of them costs nothing.
 */
export async function withTripCreateLock<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"trips:create"}, 0))`);
    return fn(tx);
  });
}

async function slugIsTaken(ex: Executor, slug: string): Promise<boolean> {
  const [row] = await ex.select({ id: trips.id }).from(trips).where(eq(trips.slug, slug)).limit(1);
  return !!row;
}

/**
 * Resolve the display name for a trip's owner. Read paths (listTrips,
 * getTripBySlug) get this via a LEFT JOIN; the write paths below can't join
 * on `.returning()`, so they call this to honor the TripFull contract instead
 * of hardcoding null. Anonymous trips (no ownerId) short-circuit with no query.
 */
async function ownerNameFor(ownerId: string | null, ex: Executor = db): Promise<string | null> {
  if (!ownerId) return null;
  const [row] = await ex.select({ name: users.name }).from(users).where(eq(users.id, ownerId)).limit(1);
  return row?.name ?? null;
}

export interface DuplicateTrip {
  slug: string;
  title: string | null;
  createdAt: Date;
}

/**
 * Normalize a title the way duplicate detection compares them: trimmed,
 * internal whitespace collapsed, lowercased. Exported so the SQL side and any
 * caller that wants to explain a match agree on one definition.
 */
export function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Find an existing trip that the given upload is a duplicate of (SHAN-514).
 *
 * Two trips count as the same trip when either holds:
 *  - their normalized titles are equal — the ordinary "dropped the same file
 *    on /trips/new twice" case, where `<title>` extraction yields the same
 *    string both times;
 *  - their HTML is byte-identical — catches the same re-upload when the
 *    second one carried a title override, so the titles differ but the
 *    itinerary does not.
 *
 * Returns the OLDEST match, so the caller points the uploader at the original
 * rather than at whichever copy happens to sort first. A null title never
 * matches on the title arm: "untitled" is not an identity.
 *
 * Scaling note: `md5(html)` is evaluated per row, so this is O(corpus bytes)
 * per upload. That is nothing for a personal site holding a handful of trips.
 * If the table ever grows, store the digest in a column at insert time and
 * compare against that instead of recomputing here.
 */
export async function findDuplicateTrip(
  input: { title: string | null; html: string },
  ex: Executor = db,
): Promise<DuplicateTrip | null> {
  const htmlHash = createHash("md5").update(input.html, "utf8").digest("hex");

  const matches = [sql`md5(${trips.html}) = ${htmlHash}`];
  if (input.title !== null) {
    const normalized = normalizeTitle(input.title);
    // Mirror normalizeTitle() in SQL so the comparison is done by the DB
    // rather than by pulling every title into memory. The whitespace class is
    // spelled `[[:space:]]` rather than `\s` on purpose: drizzle's `sql` tag
    // reads the COOKED template strings, so a lone backslash would be eaten
    // and leave a regex that collapses runs of the letter "s".
    if (normalized) {
      matches.push(
        sql`lower(btrim(regexp_replace(${trips.title}, '[[:space:]]+', ' ', 'g'))) = ${normalized}`,
      );
    }
  }

  const [row] = await ex
    .select({ slug: trips.slug, title: trips.title, createdAt: trips.createdAt })
    .from(trips)
    .where(or(...matches))
    .orderBy(asc(trips.createdAt), asc(trips.id))
    .limit(1);

  return row ?? null;
}

export async function createTrip(
  input: {
    ownerId: string | null;
    title: string | null;
    html: string;
    sourceFilename: string | null;
  },
  ex: Executor = db,
): Promise<TripFull> {
  const slug = await generateUniqueSlug(input.title, (candidate) => slugIsTaken(ex, candidate));
  const [row] = await ex
    .insert(trips)
    .values({
      slug,
      ownerId: input.ownerId,
      title: input.title,
      html: input.html,
      sourceFilename: input.sourceFilename,
    })
    .returning();
  return { ...row, ownerName: await ownerNameFor(row.ownerId, ex) };
}

/**
 * List trip metadata (no html), newest first.
 *
 * Pagination is opt-in and keyset-based, mirroring the journal
 * /entries pattern:
 *  - No opts → return every trip (unchanged legacy behavior).
 *  - opts.limit → return at most `limit` rows.
 *  - opts.cursor (compound keyset cursor for the last row seen) → return only
 *    rows strictly after it, so pages neither overlap nor skip.
 * An invalid cursor string is ignored rather than throwing (the route
 * validator already guards shape; this is defense in depth).
 */
export async function listTrips(opts: { limit?: number; cursor?: string } = {}): Promise<TripListItem[]> {
  const conditions = [];
  const cursor = parseKeysetCursor(opts.cursor);
  if (cursor) conditions.push(keysetBefore(trips.createdAt, trips.id, cursor));

  const query = db
    .select({
      id: trips.id,
      slug: trips.slug,
      title: trips.title,
      ownerId: trips.ownerId,
      ownerName: users.name,
      createdAt: trips.createdAt,
      updatedAt: trips.updatedAt,
    })
    .from(trips)
    .leftJoin(users, eq(users.id, trips.ownerId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(trips.createdAt), desc(trips.id));

  return opts.limit ? await query.limit(opts.limit) : await query;
}

export async function getTripBySlug(slug: string): Promise<TripFull | null> {
  const [row] = await db
    .select({
      id: trips.id,
      slug: trips.slug,
      title: trips.title,
      html: trips.html,
      sourceFilename: trips.sourceFilename,
      ownerId: trips.ownerId,
      ownerName: users.name,
      createdAt: trips.createdAt,
      updatedAt: trips.updatedAt,
    })
    .from(trips)
    .leftJoin(users, eq(users.id, trips.ownerId))
    .where(eq(trips.slug, slug))
    .limit(1);
  return row ?? null;
}

/**
 * Update by slug — no ownership check (trips are a free-for-all). Only
 * fields present in `patch` are written; missing fields are left alone.
 * Returns null when the slug doesn't exist.
 */
export async function updateTripBySlug(
  slug: string,
  patch: { html?: string; title?: string | null; sourceFilename?: string | null },
): Promise<TripFull | null> {
  // SHAN-757: updatedAt drives the trip's "edited" badge, so a PUT that
  // re-sends the stored itinerary must keep it. Stamp now() only when a
  // patched column differs from the stored one, decided inside the UPDATE as
  // in blog's updatePostMeta (SHAN-756).
  const changed: SQL[] = [];
  const set: Record<string, unknown> = {};
  if (patch.html !== undefined) {
    set.html = patch.html;
    changed.push(sql`${trips.html} is distinct from ${patch.html}`);
  }
  if (patch.title !== undefined) {
    set.title = patch.title;
    changed.push(sql`${trips.title} is distinct from ${patch.title}`);
  }
  if (patch.sourceFilename !== undefined) {
    set.sourceFilename = patch.sourceFilename;
    changed.push(sql`${trips.sourceFilename} is distinct from ${patch.sourceFilename}`);
  }
  set.updatedAt = changed.length
    ? sql`case when ${or(...changed)} then now() else ${trips.updatedAt} end`
    : new Date();

  const [row] = await db
    .update(trips)
    .set(set)
    .where(eq(trips.slug, slug))
    .returning();
  if (!row) return null;
  return { ...row, ownerName: await ownerNameFor(row.ownerId) };
}

/** Delete by slug — no ownership check. Anyone can nuke any trip. */
export async function deleteTripBySlug(slug: string): Promise<boolean> {
  const result = await db
    .delete(trips)
    .where(eq(trips.slug, slug))
    .returning({ id: trips.id });
  return result.length > 0;
}
