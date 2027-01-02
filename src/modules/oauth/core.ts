// Pure pieces of the MCP OAuth flow: the public origin and resource, the
// metadata documents, redirect-URI rules and PKCE. No database, no Hono, so
// all of it is testable on its own.

import { createHash } from "node:crypto";
import { ALLOWED_SCOPES, type Scope } from "@/modules/auth/scopes";
import { trimTrailing } from "@/modules/shared/linear-text";

/**
 * The site's public origin. The frontend rewrites /api and /.well-known to
 * this backend, so every URL a client sees is on shanejli.com, never the
 * Railway origin (blocked on some networks, see modules/mcp/CLAUDE.md).
 */
export function publicOrigin(): string {
  return trimTrailing(process.env.PUBLIC_ORIGIN ?? "https://shanejli.com", "/");
}

/** The protected resource: the MCP endpoint, as a client names it. */
export function mcpResource(): string {
  return `${publicOrigin()}/api/mcp`;
}

/** The URL the MCP 401 points at (RFC 9728 path-suffixed form). */
export function resourceMetadataUrl(): string {
  return `${publicOrigin()}/.well-known/oauth-protected-resource/api/mcp`;
}

/** The authorize page lives on the frontend, where Google sign-in already works. */
export function authorizePageUrl(): string {
  return `${publicOrigin()}/oauth/authorize`;
}

export const CODE_TTL_MS = 5 * 60 * 1000;

export function protectedResourceMetadata() {
  return {
    resource: mcpResource(),
    authorization_servers: [publicOrigin()],
    scopes_supported: [...ALLOWED_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "shanejli.com",
    resource_documentation: `${publicOrigin()}/docs/mcp`,
  };
}

export function authorizationServerMetadata() {
  const o = publicOrigin();
  return {
    issuer: o,
    authorization_endpoint: authorizePageUrl(),
    token_endpoint: `${o}/api/oauth/token`,
    registration_endpoint: `${o}/api/oauth/register`,
    scopes_supported: [...ALLOWED_SCOPES],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    code_challenge_methods_supported: ["S256"],
    // RFC 9207: the redirect carries `iss`, so a client talking to several
    // servers can tell which one answered.
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${o}/docs/mcp`,
  };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A redirect URI a client may register: https anywhere, or http only on a
 * loopback host (native apps such as Claude Code, RFC 8252). No fragment, no
 * credentials, nothing else (a custom scheme could be claimed by any app).
 */
export function registrableRedirect(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK.has(u.hostname);
}

/**
 * Whether a requested redirect_uri matches one the client registered: exactly,
 * except that a loopback redirect may use any port (RFC 8252 §7.3, native
 * apps pick a free port per sign-in).
 */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  if (req.protocol !== "http:" || !LOOPBACK.has(req.hostname)) return false;
  return registered.some((r) => {
    try {
      const reg = new URL(r);
      return (
        reg.protocol === "http:" &&
        reg.hostname === req.hostname &&
        reg.pathname === req.pathname &&
        reg.search === req.search
      );
    } catch {
      return false;
    }
  });
}

/** RFC 7636: 43..128 chars of the unreserved set. */
export const PKCE_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;

export function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function pkceMatches(verifier: string, challenge: string): boolean {
  return PKCE_PATTERN.test(verifier) && s256(verifier) === challenge;
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/**
 * The scopes a sign-in grants. No `scope` asks for everything the connector
 * can use (every PAT scope), which is what an MCP client that names none
 * wants. Otherwise the known names in it; an unknown name is refused, so a
 * client never believes it holds a scope it does not.
 */
export function parseScopes(raw: string | undefined | null): Scope[] | { unknown: string[] } {
  const asked = (raw ?? "").split(/\s+/).filter(Boolean);
  if (asked.length === 0) return [...ALLOWED_SCOPES];
  const known = new Set<string>(ALLOWED_SCOPES);
  const unknown = asked.filter((s) => !known.has(s));
  if (unknown.length) return { unknown };
  return ALLOWED_SCOPES.filter((s) => asked.includes(s));
}

/**
 * RFC 8707: a `resource` must name this server's MCP endpoint (or the origin
 * itself). Anything else is a token meant for someone else.
 */
export function resourceAllowed(resource: string | undefined | null): boolean {
  if (!resource) return true;
  const norm = (s: string) => {
    try {
      const u = new URL(s);
      return `${u.origin}${trimTrailing(u.pathname, "/")}`;
    } catch {
      return null;
    }
  };
  const r = norm(resource);
  return r !== null && (r === norm(mcpResource()) || r === norm(publicOrigin()));
}

/** Append OAuth response parameters to a redirect URI, keeping its own query. */
export function withParams(redirectUri: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}
