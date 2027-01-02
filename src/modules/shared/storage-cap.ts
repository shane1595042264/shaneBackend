// How much accounts other than the site's owner may store, across the whole
// site. Sign-in is open to any Google account, so without this one visitor
// with a script could fill the database. The owner is never measured.
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { resolveAuth } from "@/modules/auth/middleware";
import { isSiteOwner } from "@/modules/courses/repo";
import { isBearerAuthed } from "./admin-auth";
import { storedByOthers } from "./stored-by-others";

const MB = 1024 * 1024;
/** Every account but the owner's, together. */
export const MAX_STORED_BY_OTHERS = 200 * MB;
/** Any one of them, so a single visitor cannot use up everybody's space. */
export const MAX_STORED_BY_ONE = 100 * MB;
/** A course's lessons are the largest text anyone sends. */
const MAX_TEXT_BODY = MB;
/** A 5 MB picture and its form around it. */
const MAX_UPLOAD_BODY = 6 * MB;
/** Signing in and app sign-up, which need a few KB. */
const MAX_SIGNED_OUT_BODY = 64 * 1024;
/** What a write may add beyond its body, such as the version a revert copies. */
const SLACK = MB / 2;

// Writes still running, which the measurement may not see yet. One container,
// so memory is enough to keep a burst from all fitting in the same space.
const running = new Set<{ userId: string; bytes: number }>();

const STORES_NOTHING = [
  /^\/api\/trip-groups\/[^/]+\/join$/,
  /^\/api\/trip-groups\/[^/]+\/itinerary\/suggestions\/[^/]+\/reject$/,
  /^\/api\/courses\/content\/validate$/,
];

const limit = (maxSize: number, error: string) =>
  bodyLimit({ maxSize, onError: (c: Context) => c.json({ error }, 413) });
const TOO_LARGE_TO_SAVE = "That is too large to save";
const toSave = { text: limit(MAX_TEXT_BODY, TOO_LARGE_TO_SAVE), upload: limit(MAX_UPLOAD_BODY, TOO_LARGE_TO_SAVE) };
const toSend = limit(MAX_TEXT_BODY, "That is too large to send");

const signedOutLimit = bodyLimit({
  maxSize: MAX_SIGNED_OUT_BODY,
  onError: (c) =>
    // A session that has ended hears that, as it does for a smaller body.
    c.req.header("Authorization")
      ? c.json({ error: "Authentication required" }, 401)
      : c.json({ error: "That is too large to send without signing in" }, 413),
});

/**
 * In front of every route, so a new one is covered without asking. Runs before
 * anything reads the body: one that is too large is refused from its header.
 * Deleting always works, which is how an account gets its space back.
 */
export const storageCap: MiddlewareHandler = async (c, next) => {
  const stores =
    ["POST", "PUT", "PATCH"].includes(c.req.method) && !STORES_NOTHING.some((path) => path.test(c.req.path));
  if (!stores && !c.req.raw.body) return next();
  const { userId } = await resolveAuth(c.req.header("Authorization"));
  if (!userId) {
    // What no account stores has caps of its own. The chat import comes from a
    // machine with its own token, in batches.
    return isBearerAuthed(c, "WECHAT_INGEST_TOKEN") ? next() : signedOutLimit(c, next);
  }
  if (await isSiteOwner(userId)) return next();
  if (!stores) return toSend(c, next);

  const mediaType = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  const kind = mediaType === "multipart/form-data" ? "upload" : "text";
  const maxSize = kind === "upload" ? MAX_UPLOAD_BODY : MAX_TEXT_BODY;
  return toSave[kind](c, async () => {
    const length = c.req.header("Transfer-Encoding") ? NaN : Number(c.req.header("Content-Length") ?? NaN);
    const write = { userId, bytes: (Number.isFinite(length) ? length : maxSize) + SLACK };
    running.add(write);
    // Summed before measuring: a write that finishes in between is then
    // counted twice, never missed.
    const others = [...running];
    const sum = (list: typeof others) => list.reduce((n, w) => n + w.bytes, 0);
    try {
      const stored = await storedByOthers();
      if (stored.total + sum(others) > MAX_STORED_BY_OTHERS) {
        c.res = c.json({ error: "The site is out of space for visitors. Ask the site's owner." }, 507);
      } else if ((stored.byAccount.get(userId) ?? 0) + sum(others.filter((w) => w.userId === userId)) > MAX_STORED_BY_ONE) {
        c.res = c.json({ error: "Your account is out of space. Delete something to add more." }, 507);
      } else await next();
    } finally {
      running.delete(write);
    }
  });
};

let tail: Promise<unknown> = Promise.resolve();
/** Runs count-then-save steps one at a time, so a burst cannot share a count. */
export function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn, fn);
  tail = run.catch(() => {});
  return run;
}
