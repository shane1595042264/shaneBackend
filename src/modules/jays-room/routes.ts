import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { requireAuth, requireBrowserSession, requireScope, type AuthVars } from "@/modules/auth/middleware";
import { requireSiteOwner } from "@/modules/auth/site-owner";
import { checkPage, readPage, writePage } from "./repo";

/**
 * A private page for the site's owner: one HTML document, kept once.
 *
 *  - GET /        the document. The owner's browser session only, no token.
 *  - GET /check   its size, sha256 and time.
 *  - PUT /        puts it in, or replaces it.
 *
 * The check and the write also take an access token of the owner's with
 * trips:write. The owner check comes before the token's, so every other account
 * gets the same 403 whatever it holds.
 *
 * The document is private: nothing here may log it or repeat it in an error.
 */
export const MAX_HTML_BYTES = 1024 * 1024;
/** JSON may spell one byte as six (\u0001). */
const MAX_BODY_BYTES = 7 * 1024 * 1024;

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
    if (html.trim() === "") return c.json({ error: "The document is empty" }, 400);
    if (html.includes("\0")) return c.json({ error: "The document contains a NUL byte, which cannot be stored" }, 400);

    const bytes = Buffer.from(html, "utf8");
    if (bytes.length > MAX_HTML_BYTES) return tooLarge(c);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (expected !== undefined && expected.toLowerCase() !== sha256) {
      return c.json(
        { error: "The document does not match the sha256 you sent. Nothing was changed.", code: "sha256_mismatch", size: bytes.length, sha256 },
        409,
      );
    }
    return c.json({ page: await writePage(html) });
  },
);
