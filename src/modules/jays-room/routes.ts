import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { requireAuth, requireBrowserSession, requireScope, type AuthVars } from "@/modules/auth/middleware";
import { requireSiteOwner } from "@/modules/auth/site-owner";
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
const MAX_EDITS = 100;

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

const tooLarge = (c: Context) => c.json({ error: "The document is too large (max 1 MB)" }, 413);

/** The text and the expected hash as sent, or null when the body has no document in it. */
async function readBody(c: Context): Promise<{ html: string; sha256: unknown } | null> {
  if ((c.req.header("Content-Type") ?? "").includes("multipart/form-data")) {
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) return null;
    // Not file.text(), which drops a byte order mark.
    const html = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await file.arrayBuffer());
    return { html, sha256: form?.get("sha256") ?? undefined };
  }
  const body = await c.req.json().catch(() => null);
  return typeof body?.html === "string" ? { html: body.html, sha256: body.sha256 } : null;
}

const sha256Of = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The answer for a document that cannot be stored, or whose hash is not the expected one. */
function refusal(c: Context, html: string, expected: string | undefined) {
  if (html.trim() === "") return c.json({ error: "The document is empty" }, 400);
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
const proofFor = (html: string) => sha256Of(`jays-room:${html}`);

jaysRoomRoutes.patch(
  "/",
  noStore,
  requireAuth,
  requireSiteOwner,
  requireScope("trips:write"),
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "The edits are too large" }, 413) }),
  async (c) => {
    const body = patchBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json(
        {
          error: `Send JSON { base, proof, edits: [{ old, new }], sha256 }: three hashes of 64 hex characters, and 1 to ${MAX_EDITS} edits whose old text is not empty`,
        },
        400,
      );
    }
    const { base, proof, edits, sha256 } = body.data;
    const baseMismatch = () =>
      c.json({ error: "The stored document is not the one with the base sha256 you sent. Nothing was changed.", code: "base_mismatch" }, 409);

    const page = await readPage();
    if (page?.sha256 !== base) return baseMismatch();
    if (proofFor(page.html) !== proof) {
      return c.json({ error: "The proof does not match the stored document. Nothing was changed.", code: "proof_mismatch" }, 409);
    }

    const applied = applyEdits(page.html, edits);
    if ("problem" in applied) {
      const { problem } = applied;
      const error =
        problem.code === "edits_overlap"
          ? `The old text of edit ${problem.edit} overlaps another edit's`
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
