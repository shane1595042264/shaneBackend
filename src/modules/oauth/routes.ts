// OAuth 2.1 for MCP connectors: what lets Claude's "custom connector" (and
// any MCP client) sign in to https://shanejli.com/api/mcp with Google instead
// of a pasted PAT. See CLAUDE.md in this folder for the flow.

import { Hono, type Context } from "hono";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { requireAuth, requireBrowserSession, type AuthVars } from "@/modules/auth/middleware";
import { mintToken } from "@/modules/auth/tokens";
import { addressLimit } from "@/modules/shared/address-limit";
import { orNull } from "@/modules/shared/read-body";
import { readJson } from "@/modules/shared/reject-nul";
import {
  authorizationServerMetadata,
  CODE_TTL_MS,
  parseScopes,
  pkceMatches,
  PKCE_PATTERN,
  protectedResourceMetadata,
  publicOrigin,
  redirectMatches,
  registrableRedirect,
  resourceAllowed,
  sha256Hex,
  withParams,
} from "./core";
import { consumeAuthCode, countClients, createAuthCode, createClient, getClient, type OAuthClientRow } from "./repo";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function oauthError(c: Context, status: 400 | 401, error: string, description: string) {
  return c.json({ error, error_description: description }, status, { "Cache-Control": "no-store" });
}

// ---------------------------------------------------------------------------
// Discovery, mounted at the app root. The frontend rewrites these paths from
// shanejli.com so the documents sit where clients look for them.
// ---------------------------------------------------------------------------

export const wellKnownRoutes = new Hono();

// RFC 9728. The path-suffixed form is what the MCP 401 points at; the bare
// form is where a client that skipped WWW-Authenticate looks first.
wellKnownRoutes.get("/oauth-protected-resource", (c) => c.json(protectedResourceMetadata()));
wellKnownRoutes.get("/oauth-protected-resource/api/mcp", (c) => c.json(protectedResourceMetadata()));
// RFC 8414. Some clients append the resource path; answer that too.
wellKnownRoutes.get("/oauth-authorization-server", (c) => c.json(authorizationServerMetadata()));
wellKnownRoutes.get("/oauth-authorization-server/api/mcp", (c) => c.json(authorizationServerMetadata()));

// ---------------------------------------------------------------------------
// /api/oauth
// ---------------------------------------------------------------------------

export const oauthRoutes = new Hono<{ Variables: AuthVars }>();

// Registration is public by design (RFC 7591: the client has nothing to sign
// in with yet), so it gets a per-address limit to keep the table small.
const REGISTER_LIMIT = 30;
const MAX_CLIENTS = 2000;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const registerLimit = addressLimit(REGISTER_LIMIT, REGISTER_WINDOW_MS);
// Several people's connectors can sign in from one address (the app's own servers).
const TOKEN_LIMIT = 60;
const tokenLimit = addressLimit(TOKEN_LIMIT, 60_000);

export function __resetRegisterLimit() {
  registerLimit.reset();
  tokenLimit.reset();
}

const registerBody = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.string().max(50).optional(),
  grant_types: z.array(z.string().max(100)).max(10).optional(),
  response_types: z.array(z.string().max(100)).max(10).optional(),
});

oauthRoutes.post("/register", async (c) => {
  if (!registerLimit.allow(c)) {
    return c.json({ error: "Too many registrations. Try again later." }, 429, { "Retry-After": "3600" });
  }

  const parsed = registerBody.safeParse(await readJson(c).catch(orNull));
  if (!parsed.success) {
    return c.json({ error: "invalid_client_metadata", error_description: "redirect_uris is required: 1 to 10 URLs" }, 400);
  }
  const body = parsed.data;
  const bad = body.redirect_uris.find((u) => !registrableRedirect(u));
  if (bad) {
    return c.json(
      {
        error: "invalid_redirect_uri",
        error_description: "Redirect URIs must be https, or http on localhost / 127.0.0.1 / [::1], with no fragment",
      },
      400,
    );
  }
  if (body.grant_types && !body.grant_types.every((g) => g === "authorization_code" || g === "refresh_token")) {
    return c.json({ error: "invalid_client_metadata", error_description: "Only authorization_code is supported" }, 400);
  }
  if (body.response_types && !body.response_types.every((r) => r === "code")) {
    return c.json({ error: "invalid_client_metadata", error_description: "Only response_type code is supported" }, 400);
  }

  const method = body.token_endpoint_auth_method ?? "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
    return c.json({ error: "invalid_client_metadata", error_description: `Unsupported token_endpoint_auth_method: ${method}` }, 400);
  }
  // No account to count this against, so the table has a cap of its own: about
  // 40 MB if every row were as large as the checks above allow.
  if ((await countClients()) >= MAX_CLIENTS) {
    return c.json({ error: "temporarily_unavailable", error_description: "Too many apps are registered" }, 507);
  }
  const secret = method === "none" ? null : randomBytes(32).toString("base64url");
  const clientName = body.client_name?.trim().slice(0, 100) || null;

  const client = await createClient({
    clientName,
    redirectUris: body.redirect_uris,
    secretHash: secret ? sha256Hex(secret) : null,
  });
  return c.json(
    {
      client_id: client.id,
      client_id_issued_at: Math.floor(new Date(client.createdAt).getTime() / 1000),
      ...(clientName ? { client_name: clientName } : {}),
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    },
    201,
    { "Cache-Control": "no-store" },
  );
});

interface AuthorizeParams {
  response_type?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  state?: string;
  resource?: string;
}

type Checked =
  | { ok: true; client: OAuthClientRow; redirectUri: string; scopes: string[] }
  // `redirectTo` only once the redirect URI is known to be the client's own:
  // before that, an error must never send the browser anywhere (RFC 6749 §4.1.2.1).
  | { ok: false; error: string; description: string; redirectTo?: string };

/** Validate an authorization request, in the order RFC 6749 asks for. */
export async function checkAuthorize(p: AuthorizeParams): Promise<Checked> {
  if (!p.client_id || !UUID.test(p.client_id)) {
    return { ok: false, error: "invalid_client", description: "Unknown client. Remove the connector and add it again." };
  }
  const client = await getClient(p.client_id);
  if (!client) {
    return { ok: false, error: "invalid_client", description: "Unknown client. Remove the connector and add it again." };
  }
  if (!p.redirect_uri || !redirectMatches(client.redirectUris, p.redirect_uri)) {
    return { ok: false, error: "invalid_request", description: "That redirect address is not one this client registered." };
  }
  const back = (error: string, description: string): Checked => ({
    ok: false,
    error,
    description,
    redirectTo: withParams(p.redirect_uri!, { error, error_description: description, state: p.state, iss: publicOrigin() }),
  });
  if (p.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  if (!p.code_challenge || !PKCE_PATTERN.test(p.code_challenge)) {
    return back("invalid_request", "A PKCE code_challenge is required.");
  }
  if (p.code_challenge_method !== "S256") return back("invalid_request", "code_challenge_method must be S256.");
  if (!resourceAllowed(p.resource)) return back("invalid_target", "That resource is not this server.");
  const scopes = parseScopes(p.scope);
  if (!Array.isArray(scopes)) return back("invalid_scope", `Unknown scope: ${scopes.unknown.join(", ")}`);
  return { ok: true, client, redirectUri: p.redirect_uri, scopes };
}

const authorizeFields = {
  response_type: z.string().max(50).optional(),
  client_id: z.string().max(100).optional(),
  redirect_uri: z.string().max(2000).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(20).optional(),
  scope: z.string().max(1000).optional(),
  state: z.string().max(2000).optional(),
  resource: z.string().max(2000).optional(),
};

// What the consent page shows: who is asking and for what. Public, because
// the page asks before the visitor has signed in; it reveals only the name
// the client gave itself.
oauthRoutes.get("/authorize", async (c) => {
  const parsed = z.object(authorizeFields).safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "invalid_request", error_description: "Malformed authorization request." }, 400);
  const checked = await checkAuthorize(parsed.data);
  if (!checked.ok) {
    return c.json({ error: checked.error, error_description: checked.description, redirect_to: checked.redirectTo ?? null }, 400);
  }
  return c.json({
    client: { name: checked.client.clientName, redirectHost: new URL(checked.redirectUri).host },
    scopes: checked.scopes,
  });
});

// The signed-in owner's answer. Browser session only: a PAT approving a new
// connector would let one token mint others.
oauthRoutes.post(
  "/authorize",
  requireAuth,
  requireBrowserSession("Approving a connector"),
  async (c) => {
    const parsed = z
      .object({ ...authorizeFields, decision: z.enum(["allow", "deny"]) })
      .safeParse(await readJson(c).catch(orNull));
    if (!parsed.success) return c.json({ error: "invalid_request", error_description: "Malformed approval." }, 400);
    const p = parsed.data;
    const checked = await checkAuthorize(p);
    if (!checked.ok) {
      return c.json({ error: checked.error, error_description: checked.description, redirect_to: checked.redirectTo ?? null }, 400);
    }
    if (p.decision === "deny") {
      return c.json({
        redirect_to: withParams(checked.redirectUri, {
          error: "access_denied",
          error_description: "The owner declined.",
          state: p.state,
          iss: publicOrigin(),
        }),
      });
    }
    const code = randomBytes(32).toString("base64url");
    await createAuthCode({
      codeHash: sha256Hex(code),
      clientId: checked.client.id,
      userId: c.get("userId") as string,
      redirectUri: checked.redirectUri,
      codeChallenge: p.code_challenge!,
      scopes: checked.scopes,
      resource: p.resource ?? null,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });
    return c.json({ redirect_to: withParams(checked.redirectUri, { code, state: p.state, iss: publicOrigin() }) });
  },
);

function secretMatches(given: string, hash: string): boolean {
  const a = Buffer.from(sha256Hex(given), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** client_secret_basic: `Basic base64(urlencode(id):urlencode(secret))` (RFC 6749 §2.3.1). */
function basicCredentials(header: string | undefined): { id: string; secret: string } | null {
  if (!header?.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const i = decoded.indexOf(":");
    if (i < 0) return null;
    return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
  } catch {
    return null;
  }
}

// The lengths /authorize allows, and room to spare for what only this route takes.
const tokenFields = z.object({
  client_id: authorizeFields.client_id,
  redirect_uri: authorizeFields.redirect_uri,
  resource: authorizeFields.resource,
  scope: authorizeFields.scope,
  client_secret: z.string().max(200).optional(),
  code: z.string().max(200).optional(),
  code_verifier: z.string().max(200).optional(),
});

oauthRoutes.post("/token", async (c) => {
  if (!tokenLimit.allow(c)) {
    return c.json(
      { error: "temporarily_unavailable", error_description: "Too many requests. Try again in a minute." },
      429,
      { "Retry-After": "60", "Cache-Control": "no-store" },
    );
  }

  // RFC 6749 says form-encoded; accept JSON too, some clients send it.
  const type = c.req.header("Content-Type") ?? "";
  let form: Record<string, string> = {};
  if (type.includes("application/json")) {
    const body = await readJson(c).catch(orNull);
    if (body && typeof body === "object") {
      for (const [k, v] of Object.entries(body)) if (typeof v === "string") form[k] = v;
    }
  } else {
    const body = (await c.req.parseBody().catch(orNull)) ?? {};
    for (const [k, v] of Object.entries(body)) if (typeof v === "string") form[k] = v;
  }

  if (form.grant_type !== "authorization_code") {
    return oauthError(c, 400, "unsupported_grant_type", "Only authorization_code is supported.");
  }
  const tooLong = tokenFields.safeParse(form).error?.issues[0].path[0];
  if (tooLong) return oauthError(c, 400, "invalid_request", `${tooLong} is too long.`);

  const basic = basicCredentials(c.req.header("Authorization"));
  const clientId = basic?.id ?? form.client_id;
  if (!clientId || !UUID.test(clientId)) return oauthError(c, 401, "invalid_client", "Unknown client.");
  const client = await getClient(clientId);
  if (!client) return oauthError(c, 401, "invalid_client", "Unknown client.");
  if (client.secretHash) {
    const secret = basic?.secret ?? form.client_secret;
    if (!secret || !secretMatches(secret, client.secretHash)) {
      return oauthError(c, 401, "invalid_client", "Client authentication failed.");
    }
  }

  if (!form.code || !form.code_verifier || !form.redirect_uri) {
    return oauthError(c, 400, "invalid_request", "code, code_verifier and redirect_uri are required.");
  }
  if (!resourceAllowed(form.resource)) return oauthError(c, 400, "invalid_target", "That resource is not this server.");

  // Spent before it is checked, so a code that fails a check below is gone
  // too: a wrong verifier or redirect is either a bug or an attack, and
  // neither should get a second try.
  const grant = await consumeAuthCode(sha256Hex(form.code));
  if (!grant || grant.clientId !== client.id) {
    return oauthError(c, 400, "invalid_grant", "The code is invalid, expired or already used. Sign in again.");
  }
  if (grant.redirectUri !== form.redirect_uri) {
    return oauthError(c, 400, "invalid_grant", "redirect_uri does not match the authorization request.");
  }
  if (!pkceMatches(form.code_verifier, grant.codeChallenge)) {
    return oauthError(c, 400, "invalid_grant", "PKCE verification failed.");
  }

  // The access token is a PAT: no expiry, revocable on /settings/tokens, held
  // to its scopes like any other. Named after the client so the owner can
  // tell which connector it is.
  const name = `${client.clientName ?? "MCP client"} (connector)`.slice(0, 80);
  const { raw } = await mintToken(grant.userId, name, grant.scopes);
  return c.json(
    { access_token: raw, token_type: "Bearer", scope: grant.scopes.join(" ") },
    200,
    { "Cache-Control": "no-store", Pragma: "no-cache" },
  );
});
