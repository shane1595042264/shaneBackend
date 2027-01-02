import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { requireAuth, requireBrowserSession, requireScope, type AuthVars } from "@/modules/auth/middleware";
import { requireSiteOwner } from "@/modules/auth/site-owner";
import { utf8 } from "@/modules/shared/utf8";
import { applyEdits } from "./edits";
import { checkPage, readPage, replacePage, writePage } from "./repo";

/**
 * A private page for the site's owner: one HTML document, kept once.
 *
 *  - GET /        the document. The owner's browser session only, no token.
 *  - GET /check   its size, sha256 and time.
 *  - PUT /        puts it in, or replaces it.
 *  - PATCH /      replaces pieces of it.
 *
 * The check and the two writes also take an access token of the owner's with
 * trips:write. The owner check comes before the token's, so every other account
 * gets the same 403 whatever it holds.
 *
 * The document is private: nothing here may log it or repeat it in an error.
 */
export const MAX_HTML_BYTES = 1024 * 1024;
/** JSON may spell one byte as six (\u0001). */
const MAX_BODY_BYTES = 7 * 1024 * 1024;
/** Pieces of a document, not one. */
const MAX_EDITS_BYTES = 2 * 1024 * 1024;
const MAX_EDITS = 100;
/** In characters: one old text, and all of them together. Searching for long ones takes long. */
const MAX_OLD = 2_000;
const MAX_OLD_TOTAL = 20_000;

export const jaysRoomRoutes = new Hono<{ Variables: AuthVars }>();

const noStore = createMiddleware(async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});

jaysRoomRoutes.get(
  "/",
  noStore,
  requireAuth,
  requireSiteOwner,
  requireBrowserSession("Reading this page"),
  async (c) => c.json({ page: await readPage() }),
);

jaysRoomRoutes.get("/check", noStore, requireAuth, requireSiteOwner, requireScope("trips:write"), async (c) =>
  c.json({ page: await checkPage() }),
);

const NOT_UTF8 = "The document is not valid UTF-8 text";
const tooLarge = (c: Context) => c.json({ error: "The document is too large (max 1 MB)" }, 413);

/** For a body that cannot be read. One that is over the limit is the limit's to answer. */
const unreadable = (error: unknown) => {
  if (error instanceof Error && error.name === "BodyLimitError") throw error;
  return null;
};

/** `json` is null when the body is not JSON. */
async function readJson(c: Context): Promise<{ isUtf8: boolean; json: any }> {
  const bytes = await c.req.arrayBuffer().catch(unreadable);
  const text = bytes && utf8(bytes);
  try {
    return { isUtf8: !bytes || text !== null, json: JSON.parse(text ?? "") };
  } catch {
    return { isUtf8: !bytes || text !== null, json: null };
  }
}

/** The text and the expected hash as sent. `html` is null when it is not UTF-8. Null when the body has no document in it. */
async function readBody(c: Context): Promise<{ html: string | null; sha256?: unknown } | null> {
  if ((c.req.header("Content-Type") ?? "").includes("multipart/form-data")) {
    const form = await c.req.formData().catch(unreadable);
    const file = form?.get("file");
    if (!(file instanceof File)) return null;
    // Not file.text(), which drops a byte order mark.
    const html = utf8(await file.arrayBuffer(), true);
    return { html, sha256: form?.get("sha256") ?? undefined };
  }
  const { isUtf8, json } = await readJson(c);
  if (!isUtf8) return { html: null };
  return typeof json?.html === "string" ? { html: json.html, sha256: json.sha256 } : null;
}

const sha256Of = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The answer for a document that cannot be stored, or whose hash is not the expected one. */
function refusal(c: Context, html: string, expected: string | undefined) {
  if (html.trim() === "") return c.json({ error: "The document is empty" }, 400);
  // Half of a character pair, which JSON can spell and UTF-8 cannot.
  if (!html.isWellFormed()) return c.json({ error: NOT_UTF8 }, 400);
  if (html.includes("\0")) return c.json({ error: "The document contains a NUL byte, which cannot be stored" }, 400);
  const size = Buffer.byteLength(html, "utf8");
  if (size > MAX_HTML_BYTES) return tooLarge(c);
  const sha256 = sha256Of(html);
  if (expected !== undefined && expected.toLowerCase() !== sha256) {
    return c.json(
      { error: "The document does not match the sha256 you sent. Nothing was changed.", code: "sha256_mismatch", size, sha256 },
      409,
    );
  }
  return null;
}

jaysRoomRoutes.put(
  "/",
  noStore,
  requireAuth,
  requireSiteOwner,
  requireScope("trips:write"),
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }),
  async (c) => {
    const sent = await readBody(c);
    if (!sent) {
      return c.json({ error: "Send the document as JSON { html } or as a multipart field named file" }, 400);
    }
    const { html, sha256: expected } = sent;
    if (html === null) return c.json({ error: NOT_UTF8 }, 400);
    if (expected !== undefined && !(typeof expected === "string" && /^[0-9a-f]{64}$/i.test(expected))) {
      return c.json({ error: "sha256 must be 64 hex characters" }, 400);
    }
    const refused = refusal(c, html, expected);
    if (refused) return refused;
    return c.json({ page: await writePage(html) });
  },
);

const hash = z.string().regex(/^[0-9a-f]{64}$/i).toLowerCase();
const patchBody = z.object({
  base: hash,
  proof: hash,
  edits: z.array(z.object({ old: z.string().min(1), new: z.string() })).min(1).max(MAX_EDITS),
  sha256: hash,
});

/**
 * The answers below tell a caller what the document does and does not contain,
 * and a token may not read it. So the caller first shows that it has the whole
 * document: this hash can be worked out from the text and from nothing else
 * the API says.
 */
const provesHaving = (html: string, proof: string) =>
  timingSafeEqual(Buffer.from(sha256Of(`jays-room:${html}`), "hex"), Buffer.from(proof, "hex"));

jaysRoomRoutes.patch(
  "/",
  noStore,
  requireAuth,
  requireSiteOwner,
  requireScope("trips:write"),
  bodyLimit({ maxSize: MAX_EDITS_BYTES, onError: (c) => c.json({ error: "The edits are too large (max 2 MB)" }, 413) }),
  async (c) => {
    const { isUtf8, json: sent } = await readJson(c);
    if (!isUtf8) return c.json({ error: "The edits are not valid UTF-8 text" }, 400);
    // Counted first: the schema would check every item of a list that is too long.
    const body = Array.isArray(sent?.edits) && sent.edits.length <= MAX_EDITS ? patchBody.safeParse(sent) : null;
    if (!body?.success) {
      return c.json(
        {
          error: `Send JSON { base, proof, edits: [{ old, new }], sha256 }: three hashes of 64 hex characters, and 1 to ${MAX_EDITS} edits whose old text is not empty`,
        },
        400,
      );
    }
    const { base, proof, edits, sha256 } = body.data;
    const lengths = edits.map((edit) => edit.old.length);
    if (Math.max(...lengths) > MAX_OLD || lengths.reduce((a, b) => a + b) > MAX_OLD_TOTAL) {
      return c.json({ error: `An old text can have ${MAX_OLD} characters, and all of them together ${MAX_OLD_TOTAL}` }, 413);
    }
    const baseMismatch = () =>
      c.json({ error: "The stored document is not the one with the base sha256 you sent. Nothing was changed.", code: "base_mismatch" }, 409);

    const page = await readPage();
    if (page?.sha256 !== base) return baseMismatch();
    if (!provesHaving(page.html, proof)) {
      return c.json({ error: "The proof does not match the stored document. Nothing was changed.", code: "proof_mismatch" }, 409);
    }

    const applied = applyEdits(page.html, edits);
    if ("problem" in applied) {
      const { problem } = applied;
      const error =
        problem.code === "edits_too_slow"
          ? "Searching the stored document for the old texts took too long"
          : problem.code === "edits_overlap"
            ? `The old text of edit ${problem.edit} overlaps an earlier edit's`
            : `The old text of edit ${problem.edit} is ${problem.found === 0 ? "not in the stored document" : "in the stored document more than once"}`;
      return c.json({ error: `${error}. Nothing was changed.`, ...problem }, 409);
    }
    const refused = refusal(c, applied.text, sha256);
    if (refused) return refused;

    // Null when somebody replaced the document since it was read above.
    const stored = await replacePage(base, applied.text);
    return stored ? c.json({ page: stored }) : baseMismatch();
  },
);
