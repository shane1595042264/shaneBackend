// src/modules/blog/routes.ts
//
// SHAN-478 Phase 1. The public blog. Structurally this is journal/routes.ts
// with the membership gate removed and the date key swapped for a slug.
//
// Read that sentence again before adding a route here: there is deliberately
// no requireJournalMembership (SHAN-475) anywhere in this file. Every GET is
// answerable by an anonymous caller. Writes are author-only, enforced per
// route by comparing post.authorId to the resolved userId.
import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@/modules/shared/zod-validator";
import { requireAuth, optionalAuth, requireScope } from "@/modules/auth/middleware";
import { requireSiteOwner } from "@/modules/auth/site-owner";
import { getUserTimezone } from "@/modules/auth/user-prefs";
import { createPATRateLimit } from "@/modules/shared/rate-limit";
import { readIfMatch } from "@/modules/shared/if-match";
import { VersionNotFoundError } from "@/modules/shared/domain-errors";
import { generateUniqueSlug } from "@/modules/trips/slug";
import {
  containsInFlightUpload,
  IN_FLIGHT_UPLOAD_MESSAGE,
  MAX_MARKDOWN_BODY,
  MAX_MARKDOWN_BODY_MESSAGE,
  trimmedRequired,
  trimmedLabels,
  int4Positive,
  int4PositiveParam,
  uuidId,
} from "@/modules/shared/validators";
import {
  createPost,
  getAdjacentPosts,
  getPostBySlug,
  listPosts,
  slugTaken,
  softDeletePost,
  updatePostMeta,
} from "./posts-repo";
import {
  appendDirectVersion,
  getVersion,
  listVersions,
  revertToVersion,
  VersionConflictError,
} from "./versions-repo";
import {
  createComment,
  deleteComment,
  listForPost as listComments,
  updateComment,
} from "./comments-repo";
import {
  listMyReactionsForPost,
  summarizePostReactions,
  togglePostReaction,
} from "./reactions-repo";
import { isAllowedEmoji } from "@/modules/journal/reactions-repo";
import { encodeKeysetCursor, keysetCursorParam } from "@/modules/shared/keyset";

const noInFlightUpload = (v: string) => !containsInFlightUpload(v);

// Per-PAT rolling-60s write limit. JWT browser sessions bypass (tokenId is
// null for them). Own bucket so blog writes don't share a budget with the
// journal.
const blogWriteLimit = createPATRateLimit({
  bucket: "blog-write",
  limitPerMinute: 30,
});

type Vars = { Variables: { userId: string | null; tokenScopes: string[] | null } };
export const blogRoutes = new Hono<Vars>();

const MAX_TITLE = 200;
const MAX_TAGS = 10;
const MAX_TAG_LEN = 40;
const MAX_COVER_URL = 500;

// A cover is either the shared uploader's own output
// (/api/journal/images/<uuid>, stored relative so it survives an origin move)
// or an absolute https URL for art hosted elsewhere. Everything else is
// rejected: an arbitrary same-origin path would let a cover point at any
// backend route, and http:/data:/javascript: are not image sources we serve.
const COVER_URL_RE =
  /^(?:\/api\/journal\/images\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|https:\/\/[^\s<>"']+)$/i;

// Nullish rather than optional: an explicit null is how a client removes a
// cover, while omitting the field leaves the existing one alone. Blank strings
// collapse to null so an emptied input doesn't persist as "".
const coverImageUrl = z
  .string()
  .max(MAX_COVER_URL)
  .nullish()
  .transform((v) => {
    if (v === undefined || v === null) return v;
    const t = v.trim();
    return t.length ? t : null;
  })
  .refine((v) => v == null || COVER_URL_RE.test(v), {
    message: "cover_image_url must be an uploaded image path or an https URL",
  });

const slugParam = z.object({
  // Matches what generateUniqueSlug can emit. Rejecting junk here keeps a
  // malformed slug from reaching the varchar(80) column as a pointless query.
  slug: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: "Invalid slug" }),
});

// SHAN-529: bounded to the int4 range because blog_versions.version_num is an
// int4 column — a larger value throws "out of range for type integer" mid-query
// instead of simply missing.
const versionNumParam = slugParam.extend({
  num: int4PositiveParam,
});

const bodyContent = z
  .string()
  .trim()
  .min(1)
  .max(MAX_MARKDOWN_BODY, { message: MAX_MARKDOWN_BODY_MESSAGE })
  .refine(noInFlightUpload, { message: IN_FLIGHT_UPLOAD_MESSAGE });

export const listQuery = z.object({
  tag: z.string().trim().min(1).max(MAX_TAG_LEN).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  // Keyset cursor on published_at. Unlike the journal (whose cursor is an
  // isoDate, SHAN-373), blog posts are ordered by a timestamp, so this really
  // is a datetime. Validated here so a malformed value 400s instead of
  // reaching Postgres and throwing "invalid input syntax for type timestamp".
  cursor: keysetCursorParam.optional(),
});

const createBody = z.object({
  title: trimmedRequired(MAX_TITLE),
  content: bodyContent,
  tags: trimmedLabels(MAX_TAG_LEN, MAX_TAGS).optional(),
  status: z.enum(["published", "draft"]).default("published"),
  cover_image_url: coverImageUrl,
});

// Every field optional: a PATCH may carry only tags, only a status flip, only
// a new body, or any combination. An empty object is rejected below rather
// than silently minting an identical version.
const updateBody = z.object({
  title: trimmedRequired(MAX_TITLE).optional(),
  content: bodyContent.optional(),
  tags: trimmedLabels(MAX_TAG_LEN, MAX_TAGS).optional(),
  status: z.enum(["published", "draft"]).optional(),
  cover_image_url: coverImageUrl,
});

const versionsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  // Same int4 bound as versionNumParam — the cursor IS a version_num.
  cursor: int4PositiveParam.optional(),
});

const revertBody = z.object({ target_version_num: int4Positive });

// ── Public reads ───────────────────────────────────────────────────

blogRoutes.get("/posts", optionalAuth, zValidator("query", listQuery), async (c) => {
  const query = c.req.valid("query");
  const viewerId = c.get("userId");
  const posts = await listPosts({
    tag: query.tag,
    q: query.q,
    limit: query.limit,
    cursor: query.cursor,
    includeDraftsForAuthorId: viewerId,
  });
  const last = posts[posts.length - 1];
  const nextCursor =
    posts.length === query.limit ? encodeKeysetCursor(last.publishedAt, last.id) : null;
  return c.json({ posts, nextCursor });
});

blogRoutes.get("/posts/:slug", optionalAuth, zValidator("param", slugParam), async (c) => {
  const { slug } = c.req.valid("param");
  const row = await getPostBySlug(slug, c.get("userId"));
  if (!row) return c.json({ error: "Not found" }, 404);
  // SHAN-495. Sent with the post rather than from a second endpoint: the
  // detail page is server-rendered and ISR-cached, so folding the neighbours
  // into the document it already fetches keeps the prev/next links crawlable
  // and costs the reader no extra round trip. Published neighbours only, even
  // when the viewer is the author previewing their own draft.
  const { prev, next } = await getAdjacentPosts({ postId: row.post.id });
  return c.json({
    post: row.post,
    author: row.author,
    title: row.currentVersion?.title ?? row.post.title,
    content: row.currentVersion?.content ?? "",
    currentVersionNum: row.currentVersion?.versionNum ?? 1,
    prev,
    next,
  });
});

blogRoutes.get(
  "/posts/:slug/versions",
  optionalAuth,
  zValidator("param", slugParam),
  zValidator("query", versionsQuery),
  async (c) => {
    const { slug } = c.req.valid("param");
    const { limit, cursor } = c.req.valid("query");
    const row = await getPostBySlug(slug, c.get("userId"));
    if (!row) return c.json({ error: "Not found" }, 404);
    const versions = await listVersions(row.post.id, { limit, cursor });
    const nextCursor =
      versions.length === limit ? versions[versions.length - 1].versionNum : null;
    return c.json({ versions, nextCursor });
  }
);

blogRoutes.get(
  "/posts/:slug/versions/:num",
  optionalAuth,
  zValidator("param", versionNumParam),
  async (c) => {
    const { slug, num } = c.req.valid("param");
    const row = await getPostBySlug(slug, c.get("userId"));
    if (!row) return c.json({ error: "Not found" }, 404);
    const version = await getVersion(row.post.id, num);
    if (!version) return c.json({ error: "Version not found" }, 404);
    return c.json({ version });
  }
);

// ── Author-only writes ─────────────────────────────────────────────

blogRoutes.post(
  "/posts",
  requireAuth,
  requireScope("entries:write"),
  requireSiteOwner,
  blogWriteLimit,
  zValidator("json", createBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { title, content, tags, status, cover_image_url } = c.req.valid("json");
    const authorTimezone = await getUserTimezone(userId);

    // generateUniqueSlug probes for a free slug and then we insert, which is
    // check-then-act: two posts created with the same title in the same
    // instant both see "my-post" as free and the second insert trips the
    // unique constraint. Retry once with a fresh slug (the second probe sees
    // the now-committed row and adds a suffix) rather than 500ing.
    for (let attempt = 0; ; attempt++) {
      const slug = await generateUniqueSlug(title, slugTaken);
      try {
        const result = await createPost({
          slug,
          title,
          authorId: userId,
          authorTimezone,
          content,
          tags,
          status,
          coverImageUrl: cover_image_url ?? null,
        });
        return c.json({ post: result.post, currentVersionNum: 1 }, 201);
      } catch (err: any) {
        const isSlugClash = err?.code === "23505" || err?.cause?.code === "23505";
        if (!isSlugClash || attempt >= 1) throw err;
      }
    }
  }
);

blogRoutes.patch(
  "/posts/:slug",
  requireAuth,
  requireScope("entries:write"),
  requireSiteOwner,
  blogWriteLimit,
  zValidator("param", slugParam),
  zValidator("json", updateBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { slug } = c.req.valid("param");
    const patch = c.req.valid("json");

    if (
      patch.title === undefined &&
      patch.content === undefined &&
      patch.tags === undefined &&
      patch.status === undefined &&
      patch.cover_image_url === undefined
    ) {
      return c.json({ error: "No fields to update" }, 400);
    }

    const row = await getPostBySlug(slug, userId);
    if (!row) return c.json({ error: "Not found" }, 404);
    if (row.post.authorId !== userId) {
      return c.json({ error: "Only the author can edit" }, 403);
    }

    // Title/body edits go into the revision history; tags, the cover and the
    // draft/published flip are plain metadata and do not.
    const touchesBody = patch.title !== undefined || patch.content !== undefined;
    let currentVersionNum = row.currentVersion?.versionNum ?? 1;

    if (touchesBody) {
      const ifMatch = readIfMatch(c);
      if (!ifMatch) return c.json({ error: "If-Match header required" }, 428);
      const ifMatchNum = parseInt(ifMatch, 10);
      if (Number.isNaN(ifMatchNum)) return c.json({ error: "Invalid If-Match" }, 400);

      try {
        const version = await appendDirectVersion({
          postId: row.post.id,
          editorId: userId,
          title: patch.title ?? row.currentVersion?.title ?? row.post.title,
          content: patch.content ?? row.currentVersion?.content ?? "",
          ifMatchVersionNum: ifMatchNum,
        });
        currentVersionNum = version.versionNum;
      } catch (err) {
        if (err instanceof VersionConflictError) {
          return c.json(
            { error: "Version conflict", currentVersionNum: err.currentVersionNum },
            409
          );
        }
        throw err;
      }
    }

    let post = row.post;
    if (
      patch.tags !== undefined ||
      patch.status !== undefined ||
      patch.cover_image_url !== undefined
    ) {
      // Runs after the version append, so its RETURNING row already carries
      // the new title and editCount.
      const updated = await updatePostMeta(slug, userId, {
        tags: patch.tags,
        status: patch.status,
        coverImageUrl: patch.cover_image_url,
      });
      if (updated) post = updated;
    } else if (touchesBody) {
      // Body-only edit: `row` was read before appendDirectVersion bumped the
      // denormalized title and editCount, so returning it verbatim hands the
      // client a pre-edit snapshot and the edit UI renders the old title until
      // it happens to refetch. Re-read instead.
      const fresh = await getPostBySlug(slug, userId);
      if (fresh) post = fresh.post;
    }

    return c.json({ post, currentVersionNum });
  }
);

blogRoutes.post(
  "/posts/:slug/revert",
  requireAuth,
  requireScope("entries:write"),
  requireSiteOwner,
  blogWriteLimit,
  zValidator("param", slugParam),
  zValidator("json", revertBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { slug } = c.req.valid("param");
    const { target_version_num } = c.req.valid("json");

    const ifMatch = readIfMatch(c);
    if (!ifMatch) return c.json({ error: "If-Match header required" }, 428);
    const ifMatchNum = parseInt(ifMatch, 10);
    if (Number.isNaN(ifMatchNum)) return c.json({ error: "Invalid If-Match" }, 400);

    const row = await getPostBySlug(slug, userId);
    if (!row) return c.json({ error: "Not found" }, 404);
    if (row.post.authorId !== userId) {
      return c.json({ error: "Only the author can revert" }, 403);
    }

    try {
      const v = await revertToVersion(row.post.id, target_version_num, userId, ifMatchNum);
      return c.json({ versionNum: v.versionNum, versionId: v.id });
    } catch (err) {
      if (err instanceof VersionConflictError) {
        return c.json(
          { error: "Version conflict", currentVersionNum: err.currentVersionNum },
          409
        );
      }
      // SHAN-530: was a message-string match. The repo throws a typed error
      // now, shared with the journal handler.
      if (err instanceof VersionNotFoundError) {
        return c.json({ error: "Target version not found" }, 404);
      }
      throw err;
    }
  }
);

blogRoutes.delete(
  "/posts/:slug",
  requireAuth,
  requireScope("entries:write"),
  requireSiteOwner,
  blogWriteLimit,
  zValidator("param", slugParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const ok = await softDeletePost(c.req.valid("param").slug, userId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found or not author" }, 404);
  }
);

// ── Social layer (SHAN-488) ────────────────────────────────────────
//
// Reads anonymous, writes any signed-in user, edit/delete author-only. Every
// route here resolves the post through getPostBySlug(slug, viewerId) first,
// which is what keeps drafts and trashed posts from growing a comment thread
// that strangers can see: that helper already returns null for both.
//
// Own rate-limit buckets rather than sharing blogWriteLimit — a chatty
// commenting PAT must not be able to exhaust the author's publish budget.
const blogCommentsLimit = createPATRateLimit({
  bucket: "blog-comments-write",
  limitPerMinute: 30,
});
const blogReactionsLimit = createPATRateLimit({
  bucket: "blog-reactions-write",
  limitPerMinute: 60,
});

const commentIdParam = z.object({ id: uuidId() });

const commentBody = z.object({
  content: z
    .string()
    .trim()
    .min(1)
    .max(10_000)
    .refine(noInFlightUpload, { message: IN_FLIGHT_UPLOAD_MESSAGE }),
});

const reactionBody = z.object({ emoji: z.string().max(32) });

blogRoutes.get(
  "/posts/:slug/comments",
  optionalAuth,
  zValidator("param", slugParam),
  async (c) => {
    const row = await getPostBySlug(c.req.valid("param").slug, c.get("userId"));
    if (!row) return c.json({ error: "Not found" }, 404);
    const comments = await listComments(row.post.id);
    return c.json({ comments });
  }
);

blogRoutes.post(
  "/posts/:slug/comments",
  requireAuth,
  requireScope("comments:write"),
  blogCommentsLimit,
  zValidator("param", slugParam),
  zValidator("json", commentBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const row = await getPostBySlug(c.req.valid("param").slug, userId);
    if (!row) return c.json({ error: "Not found" }, 404);
    const authorTimezone = await getUserTimezone(userId);
    const comment = await createComment({
      postId: row.post.id,
      authorId: userId,
      authorTimezone,
      content: c.req.valid("json").content,
    });
    return c.json({ comment }, 201);
  }
);

blogRoutes.patch(
  "/comments/:id",
  requireAuth,
  requireScope("comments:write"),
  blogCommentsLimit,
  zValidator("param", commentIdParam),
  zValidator("json", commentBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const updated = await updateComment(
      c.req.valid("param").id,
      userId,
      c.req.valid("json").content
    );
    // One 404 for both "no such comment" and "not yours": distinguishing them
    // would let anyone probe which comment ids exist.
    if (!updated) return c.json({ error: "Not found or not author" }, 404);
    return c.json({ comment: updated });
  }
);

blogRoutes.delete(
  "/comments/:id",
  requireAuth,
  requireScope("comments:write"),
  blogCommentsLimit,
  zValidator("param", commentIdParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const ok = await deleteComment(c.req.valid("param").id, userId);
    if (!ok) return c.json({ error: "Not found or not authorized" }, 404);
    return c.body(null, 204);
  }
);

blogRoutes.get(
  "/posts/:slug/reactions",
  optionalAuth,
  zValidator("param", slugParam),
  async (c) => {
    const viewerId = c.get("userId");
    const row = await getPostBySlug(c.req.valid("param").slug, viewerId);
    if (!row) return c.json({ error: "Not found" }, 404);
    const summary = await summarizePostReactions(row.post.id);
    const mine = viewerId
      ? (await listMyReactionsForPost(row.post.id, viewerId)).map((r) => r.emoji)
      : [];
    return c.json({ summary, mine });
  }
);

blogRoutes.post(
  "/posts/:slug/reactions",
  requireAuth,
  requireScope("reactions:write"),
  blogReactionsLimit,
  zValidator("param", slugParam),
  zValidator("json", reactionBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { emoji } = c.req.valid("json");
    // Validated against the shared allowlist rather than the zod schema so an
    // unknown emoji is a 400, not a Postgres enum cast error at insert time.
    if (!isAllowedEmoji(emoji)) return c.json({ error: "Invalid emoji" }, 400);
    const row = await getPostBySlug(c.req.valid("param").slug, userId);
    if (!row) return c.json({ error: "Not found" }, 404);
    const result = await togglePostReaction(userId, row.post.id, emoji);
    if (!result) return c.json({ error: "Not found" }, 404);
    return c.json({ result });
  }
);
