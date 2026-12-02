// src/modules/blog/posts-repo.ts
//
// SHAN-478 Phase 1. The public counterpart to journal/entries-repo.ts.
// Same shape of work, two divergences worth knowing before you edit:
//   - the natural key is a slug, not a date, so every lookup takes a slug
//   - nothing here filters by membership; published rows are world-readable
import { createHash } from "node:crypto";
import { and, asc, desc, eq, or, ilike, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { blogPosts, blogVersions, users } from "@/db/schema";
import { keysetBefore, parseKeysetCursor } from "@/modules/shared/keyset";
import { countBodyWords } from "@/modules/shared/word-count";
import { likeContains } from "@/modules/shared/like";

const EXCERPT_SOURCE_LEN = 500;
// When a search (q) matches deep in the body, start the excerpt this many
// chars earlier so the matched term is visible in the result card.
const SNIPPET_CONTEXT_BEFORE = 60;

export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function slugTaken(slug: string): Promise<boolean> {
  const [row] = await db
    .select({ id: blogPosts.id })
    .from(blogPosts)
    .where(eq(blogPosts.slug, slug))
    .limit(1);
  return !!row;
}

export async function createPost(input: {
  slug: string;
  title: string;
  authorId: string;
  /** IANA timezone snapshot. Falls back to America/Chicago if omitted (test convenience). */
  authorTimezone?: string;
  content: string;
  tags?: string[];
  status?: "published" | "draft";
  /** Relative /api/journal/images/<id> path, or null for no cover. */
  coverImageUrl?: string | null;
}): Promise<{
  post: typeof blogPosts.$inferSelect;
  version: typeof blogVersions.$inferSelect;
}> {
  return db.transaction(async (tx) => {
    const [post] = await tx
      .insert(blogPosts)
      .values({
        slug: input.slug,
        title: input.title,
        authorId: input.authorId,
        authorTimezone: input.authorTimezone ?? "America/Chicago",
        tags: input.tags ?? [],
        status: input.status ?? "published",
        coverImageUrl: input.coverImageUrl ?? null,
        // Denormalized reading-time input (SHAN-541), set here and in
        // appendDirectVersion, the only other place a body is written.
        wordCount: countBodyWords(input.content),
      })
      .returning();

    const [version] = await tx
      .insert(blogVersions)
      .values({
        postId: post.id,
        versionNum: 1,
        title: input.title,
        content: input.content,
        contentHash: hashContent(input.content),
        editorId: input.authorId,
        source: "direct",
      })
      .returning();

    await tx
      .update(blogPosts)
      .set({ currentVersionId: version.id })
      .where(eq(blogPosts.id, post.id));

    return { post: { ...post, currentVersionId: version.id }, version };
  });
}

/**
 * Public read of a single post. `viewerId` only ever widens what is visible:
 * a draft is returned to its own author so the compose/preview flow in Phase 3
 * can reuse this same endpoint. Trashed posts are returned to nobody.
 */
export async function getPostBySlug(slug: string, viewerId?: string | null) {
  const [row] = await db
    .select({
      post: blogPosts,
      currentVersion: blogVersions,
      authorName: users.name,
      authorAvatarUrl: users.avatarUrl,
    })
    .from(blogPosts)
    .leftJoin(blogVersions, eq(blogPosts.currentVersionId, blogVersions.id))
    .leftJoin(users, eq(users.id, blogPosts.authorId))
    .where(eq(blogPosts.slug, slug))
    .limit(1);
  if (!row) return null;
  if (row.post.status === "trashed") return null;
  if (row.post.status === "draft" && row.post.authorId !== viewerId) return null;

  const { authorName, authorAvatarUrl, ...rest } = row;
  return {
    ...rest,
    author: { id: rest.post.authorId, name: authorName, avatarUrl: authorAvatarUrl },
  };
}

export async function listPosts(opts: {
  /** Single tag filter, matched against the tags jsonb array. */
  tag?: string;
  /** Case-insensitive search across title and current body. */
  q?: string;
  limit: number;
  /** Keyset cursor for the last row on the previous page (publishedAt + id). */
  cursor?: string;
  /**
   * When set, list this author's drafts alongside their published posts.
   * Callers pass the signed-in user id; anonymous callers pass nothing and
   * only ever see published rows.
   */
  includeDraftsForAuthorId?: string | null;
}) {
  const visible = opts.includeDraftsForAuthorId
    ? or(
        eq(blogPosts.status, "published"),
        and(
          eq(blogPosts.status, "draft"),
          eq(blogPosts.authorId, opts.includeDraftsForAuthorId)
        )
      )!
    : eq(blogPosts.status, "published");

  const where = [visible];
  const cursor = parseKeysetCursor(opts.cursor);
  if (cursor) {
    where.push(keysetBefore(blogPosts.publishedAt, blogPosts.id, cursor));
  }
  if (opts.tag) {
    // Containment against the jsonb array. Parameterized as a one-element
    // array literal so a tag with a quote or brace can't break out.
    where.push(sql`${blogPosts.tags} @> ${JSON.stringify([opts.tag])}::jsonb`);
  }
  if (opts.q) {
    // Escape LIKE wildcards so a literal % or _ is matched as itself.
    // Shared with the journal and the two vocab searches since SHAN-545.
    const pattern = likeContains(opts.q);
    where.push(
      or(ilike(blogPosts.title, pattern), ilike(blogVersions.content, pattern))!
    );
  }

  // Same excerpt-windowing trick as the journal list: when searching, slide
  // the excerpt back a little so the hit is inside the snippet.
  const excerptStart = opts.q
    ? sql`greatest(1, position(lower(${opts.q}) in lower(${blogVersions.content})) - ${SNIPPET_CONTEXT_BEFORE})`
    : sql`1`;
  const leadingEllipsis = sql`case when ${excerptStart} > 1 then '…' else '' end`;

  const rows = await db
    .select({
      id: blogPosts.id,
      slug: blogPosts.slug,
      title: blogPosts.title,
      authorId: blogPosts.authorId,
      authorTimezone: blogPosts.authorTimezone,
      currentVersionId: blogPosts.currentVersionId,
      status: blogPosts.status,
      coverImageUrl: blogPosts.coverImageUrl,
      tags: blogPosts.tags,
      editCount: blogPosts.editCount,
      // Denormalized (SHAN-488) precisely so the index tile can show a count
      // without a correlated subquery per row.
      commentCount: blogPosts.commentCount,
      // SHAN-541. Same reason: a tile's reading time cannot come from the
      // 500-char excerpt below, which is ~80 words for every post.
      wordCount: blogPosts.wordCount,
      publishedAt: blogPosts.publishedAt,
      createdAt: blogPosts.createdAt,
      updatedAt: blogPosts.updatedAt,
      contentExcerpt: sql<string | null>`${leadingEllipsis} || substring(${blogVersions.content} from ${excerptStart} for ${EXCERPT_SOURCE_LEN})`,
      authorName: users.name,
      authorAvatarUrl: users.avatarUrl,
    })
    .from(blogPosts)
    .leftJoin(blogVersions, eq(blogPosts.currentVersionId, blogVersions.id))
    .leftJoin(users, eq(users.id, blogPosts.authorId))
    .where(and(...where))
    .orderBy(desc(blogPosts.publishedAt), desc(blogPosts.id))
    .limit(opts.limit);

  return rows.map(({ authorName, authorAvatarUrl, ...rest }) => ({
    ...rest,
    author: { id: rest.authorId, name: authorName, avatarUrl: authorAvatarUrl },
  }));
}

/**
 * SHAN-495. The chronological neighbours of one post, for the prev/next pair
 * at the foot of /blog/[slug].
 *
 * Two rules worth keeping:
 *   - Published only. The pivot may itself be a draft (its author is allowed
 *     to preview it), but the links render into a document that is cached for
 *     every visitor, so a neighbour must be something anyone may read.
 *   - Ordered by (published_at, id), not published_at alone. Two posts can
 *     share a timestamp (a seeded import, or two publishes inside the same
 *     clock tick), and without the id tie-break one of them would be
 *     unreachable from the other while both claimed the same neighbour.
 *
 * The pivot's own key is read back inside the query instead of being passed in
 * as a JS value, and that is load-bearing rather than tidiness. published_at is
 * timestamptz, which Postgres keeps to microseconds, while node-postgres parses
 * it into a Date, which only holds milliseconds. A round-tripped pivot is
 * therefore strictly LESS than the row it came from (.603406 arrives as .603),
 * so "published_at > pivot" matched the pivot itself, and because the newer
 * side scans ascending it matched it FIRST: every post's next link pointed back
 * at the post you were already reading. Comparing inside Postgres keeps full
 * precision and excludes the pivot exactly.
 *
 * Row comparison rather than an unrolled OR because the RHS is a one-row
 * subquery, which makes (published_at, id) < (pivot) both the tie-break and the
 * self-exclusion in one predicate. A pivot id that matches nothing yields NULL,
 * so both sides come back null rather than erroring. Served by
 * blog_posts_status_published_idx in both directions.
 */
export async function getAdjacentPosts(pivot: {
  postId: string;
}): Promise<{
  prev: { slug: string; title: string } | null;
  next: { slug: string; title: string } | null;
}> {
  const published = eq(blogPosts.status, "published");
  // Denormalized title (kept in step by appendDirectVersion), so neither side
  // has to join blog_versions just to label a link.
  const columns = { slug: blogPosts.slug, title: blogPosts.title };
  // Aliased to p so the self-reference can't collide with the outer query.
  const pivotKey = sql`(select p.published_at, p.id from blog_posts p where p.id = ${pivot.postId}::uuid)`;
  const key = sql`(${blogPosts.publishedAt}, ${blogPosts.id})`;

  const older = db
    .select(columns)
    .from(blogPosts)
    .where(and(published, sql`${key} < ${pivotKey}`))
    .orderBy(desc(blogPosts.publishedAt), desc(blogPosts.id))
    .limit(1);

  const newer = db
    .select(columns)
    .from(blogPosts)
    .where(and(published, sql`${key} > ${pivotKey}`))
    .orderBy(asc(blogPosts.publishedAt), asc(blogPosts.id))
    .limit(1);

  const [prevRows, nextRows] = await Promise.all([older, newer]);
  return { prev: prevRows[0] ?? null, next: nextRows[0] ?? null };
}

/**
 * Metadata-only update. Title and body changes do NOT come through here —
 * those mint a new version via versions-repo.appendDirectVersion, because
 * they belong in the revision history. This handles tags and the
 * draft/published flip, plus the cover image, none of which do.
 */
export async function updatePostMeta(
  slug: string,
  authorId: string,
  patch: {
    tags?: string[];
    status?: "published" | "draft";
    /** Explicit null clears the cover; undefined leaves it untouched. */
    coverImageUrl?: string | null;
  }
) {
  // SHAN-756: updatedAt is the post's sitemap lastmod and its feed
  // date_modified, so a PATCH that repeats the stored metadata must keep it.
  // Stamp now() only when a patched column differs from the stored one,
  // decided inside the UPDATE as in courses' updateCourse. tags is jsonb and
  // drizzle expands a bare array param into a list, so it is compared as
  // serialized jsonb.
  const changed: SQL[] = [];
  const set: Record<string, unknown> = {};
  if (patch.tags !== undefined) {
    set.tags = patch.tags;
    changed.push(sql`${blogPosts.tags} is distinct from ${JSON.stringify(patch.tags)}::jsonb`);
  }
  if (patch.coverImageUrl !== undefined) {
    set.coverImageUrl = patch.coverImageUrl;
    changed.push(sql`${blogPosts.coverImageUrl} is distinct from ${patch.coverImageUrl}`);
  }
  if (patch.status !== undefined) {
    changed.push(sql`${blogPosts.status} is distinct from ${patch.status}`);
    set.status = patch.status;
    // Publishing should date the post from now, not from whenever the draft
    // was started, otherwise it lands mid-list already buried. Guarded in SQL
    // against the OLD status so re-PATCHing an already-published post with
    // status:"published" (which the tag editor does on every save) does not
    // keep bumping it back to the top of the index.
    if (patch.status === "published") {
      set.publishedAt = sql`case when ${blogPosts.status} = 'draft' then now() else ${blogPosts.publishedAt} end`;
    }
  }
  set.updatedAt = changed.length
    ? sql`case when ${or(...changed)} then now() else ${blogPosts.updatedAt} end`
    : new Date();
  const [row] = await db
    .update(blogPosts)
    .set(set)
    .where(and(eq(blogPosts.slug, slug), eq(blogPosts.authorId, authorId)))
    .returning();
  return row ?? null;
}

export async function softDeletePost(slug: string, authorId: string): Promise<boolean> {
  const result = await db
    .update(blogPosts)
    .set({ status: "trashed", updatedAt: new Date() })
    .where(and(eq(blogPosts.slug, slug), eq(blogPosts.authorId, authorId)))
    .returning({ id: blogPosts.id });
  return result.length > 0;
}
