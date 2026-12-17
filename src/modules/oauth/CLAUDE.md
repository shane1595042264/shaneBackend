# `modules/oauth` — module notes

OAuth 2.1 sign-in for the MCP server (`modules/mcp`), so Claude's custom connectors (and any MCP client that follows the MCP authorization spec) connect with Google sign-in instead of a pasted PAT. Without it, Claude fails with "Couldn't register with the sign-in service".

## Flow

1. A client calls `POST /api/mcp` with no token. The 401 carries `WWW-Authenticate: Bearer realm="shanejli.com", resource_metadata="https://shanejli.com/.well-known/oauth-protected-resource/api/mcp"`.
2. `GET /.well-known/oauth-protected-resource[/api/mcp]` (RFC 9728) names the resource `https://shanejli.com/api/mcp` and this site as its authorization server.
3. `GET /.well-known/oauth-authorization-server` (RFC 8414) lists the endpoints below.
4. `POST /api/oauth/register` (RFC 7591, public, 30 per address per hour) stores a client in `oauth_clients`. Redirect URIs must be https, or http on a loopback host (any port at authorize time, RFC 8252). `token_endpoint_auth_method` `none` (Claude's), `client_secret_post` or `client_secret_basic`; a secret is stored only as its sha256.
5. The browser goes to `https://shanejli.com/oauth/authorize?...`, a frontend page (`shaneFrontend/apps/shell/app/oauth/authorize`). It asks `GET /api/oauth/authorize` what is being requested, signs the owner in with the site's Google login (AuthGate) and posts Allow/Deny to `POST /api/oauth/authorize` with the browser JWT (`requireBrowserSession`: a PAT cannot approve a connector). Allow stores a one-time code in `oauth_auth_codes` (sha256 only, 5 minutes) and returns the redirect with `code`, `state` and `iss`.
6. `POST /api/oauth/token` (`grant_type=authorization_code`, form or JSON) spends the code in one UPDATE (unused and unexpired, so a replay or a race gets nothing), checks client, redirect URI and PKCE S256, and returns `{ access_token, token_type: "Bearer", scope }`.

The access token is an ordinary PAT minted with `mintToken`, named `<client name> (connector)`, with the scopes asked for (none asked = every scope in `auth/scopes.ts`). It does not expire, so there is no refresh token; revoking it at `/settings/tokens` disconnects the client, and the next MCP call gets the 401 that starts the flow again.

## Rules worth keeping

- Every URL a client sees is on `PUBLIC_ORIGIN` (default `https://shanejli.com`), never the Railway origin. The frontend rewrites `/.well-known/oauth-*` and `/api/*` to this backend; `/oauth/authorize` is the frontend page.
- Until the redirect URI is known to be the client's own, an authorize error is shown, never redirected (RFC 6749 §4.1.2.1). After that, errors go back to the client with `error`, `state` and `iss`.
- `resource` (RFC 8707), when sent, must be the MCP endpoint or the origin.
- The code is spent before the PKCE and redirect checks, so a failed exchange cannot be retried with the same code.

## Files

- `core.ts` — pure: origins, metadata documents, redirect rules, PKCE, scope parsing.
- `repo.ts` — `oauth_clients` and `oauth_auth_codes` queries (migration `0059`).
- `routes.ts` — `wellKnownRoutes` (mounted at `/.well-known`) and `oauthRoutes` (`/api/oauth`).

## Tests

`tests/modules/oauth/` — `core.test.ts`, `routes.test.ts` (mocked repo and `mintToken`, faked `requireAuth`), `app-mount.test.ts` (the MCP 401 header and the mounts on the real app).
