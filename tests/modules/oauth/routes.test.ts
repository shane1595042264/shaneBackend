import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { createHash } from "node:crypto";

const m = vi.hoisted(() => ({
  createClient: vi.fn(),
  countClients: vi.fn(async () => 3),
  getClient: vi.fn(),
  createAuthCode: vi.fn(),
  consumeAuthCode: vi.fn(),
  mintToken: vi.fn(),
}));

vi.mock("@/modules/oauth/repo", () => ({
  createClient: m.createClient,
  countClients: m.countClients,
  getClient: m.getClient,
  createAuthCode: m.createAuthCode,
  consumeAuthCode: m.consumeAuthCode,
}));
vi.mock("@/modules/auth/tokens", () => ({ mintToken: m.mintToken }));
// Fake only the token resolution; keep the real requireBrowserSession.
// X-Test-Scopes marks the caller as a PAT.
vi.mock("@/modules/auth/middleware", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/auth/middleware")>();
  return {
    ...actual,
    requireAuth: async (c: any, next: any) => {
      const u = c.req.header("X-Test-User");
      if (!u) return c.json({ error: "auth" }, 401);
      const scopes = c.req.header("X-Test-Scopes");
      c.set("userId", u);
      c.set("tokenScopes", scopes === undefined ? null : scopes.split(",").filter(Boolean));
      c.set("tokenId", scopes === undefined ? null : "tok1");
      await next();
    },
  };
});

import { oauthRoutes, wellKnownRoutes, __resetRegisterLimit } from "@/modules/oauth/routes";
import { ALLOWED_SCOPES } from "@/modules/auth/scopes";

const app = new Hono().route("/.well-known", wellKnownRoutes).route("/api/oauth", oauthRoutes);

const CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const publicClient = {
  id: CLIENT_ID,
  clientName: "Claude",
  redirectUris: [REDIRECT],
  secretHash: null,
  createdAt: new Date("2026-12-17T00:00:00Z"),
};

const AUTH_QUERY = {
  response_type: "code",
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT,
  code_challenge: CHALLENGE,
  code_challenge_method: "S256",
  state: "st-1",
  resource: "https://shanejli.com/api/mcp",
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetRegisterLimit();
  m.getClient.mockResolvedValue(publicClient);
});

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function tokenForm(fields: Record<string, string>, headers: Record<string, string> = {}) {
  return app.request("/api/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

describe("discovery", () => {
  it.each([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
  ])("%s names the MCP resource and this server", async (p) => {
    const res = await app.request(p);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.resource).toBe("https://shanejli.com/api/mcp");
    expect(body.authorization_servers).toEqual(["https://shanejli.com"]);
  });

  it.each(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/api/mcp"])(
    "%s lists the registration endpoint",
    async (p) => {
      const body = await (await app.request(p)).json();
      expect(body.registration_endpoint).toBe("https://shanejli.com/api/oauth/register");
    },
  );
});

describe("POST /register", () => {
  it("registers a public client the way Claude does", async () => {
    m.createClient.mockResolvedValue(publicClient);
    const res = await post("/api/oauth/register", {
      client_name: "Claude",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.client_id).toBe(CLIENT_ID);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.client_secret).toBeUndefined();
    expect(m.createClient).toHaveBeenCalledWith({ clientName: "Claude", redirectUris: [REDIRECT], secretHash: null });
  });

  it("issues a secret to a confidential client and stores only its hash", async () => {
    m.createClient.mockImplementation(async (v: any) => ({ ...publicClient, ...v }));
    const res = await post("/api/oauth/register", {
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "client_secret_post",
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(typeof body.client_secret).toBe("string");
    expect(m.createClient.mock.calls[0][0].secretHash).toBe(sha(body.client_secret));
  });

  it.each([
    [{}, "invalid_client_metadata"],
    [{ redirect_uris: [] }, "invalid_client_metadata"],
    [{ redirect_uris: ["http://evil.example/cb"] }, "invalid_redirect_uri"],
    [{ redirect_uris: [REDIRECT], grant_types: ["client_credentials"] }, "invalid_client_metadata"],
    [{ redirect_uris: [REDIRECT], response_types: ["token"] }, "invalid_client_metadata"],
    [{ redirect_uris: [REDIRECT], token_endpoint_auth_method: "private_key_jwt" }, "invalid_client_metadata"],
  ])("refuses %j with %s", async (body, error) => {
    const res = await post("/api/oauth/register", body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(error);
    expect(m.createClient).not.toHaveBeenCalled();
  });

  it("registers nobody new once the table is at its cap", async () => {
    m.createClient.mockClear();
    m.countClients.mockResolvedValueOnce(2000);
    expect((await post("/api/oauth/register", { redirect_uris: [REDIRECT] }, { "X-Forwarded-For": "203.0.113.11" })).status).toBe(507);
    expect(m.createClient).not.toHaveBeenCalled();
  });

  it("limits registrations per address", async () => {
    m.createClient.mockResolvedValue(publicClient);
    const h = { "X-Forwarded-For": "203.0.113.9" };
    for (let i = 0; i < 30; i++) expect((await post("/api/oauth/register", { redirect_uris: [REDIRECT] }, h)).status).toBe(201);
    expect((await post("/api/oauth/register", { redirect_uris: [REDIRECT] }, h)).status).toBe(429);
    expect((await post("/api/oauth/register", { redirect_uris: [REDIRECT] }, { "X-Forwarded-For": "203.0.113.10" })).status).toBe(201);
  });
});

describe("GET /authorize (what the consent page shows)", () => {
  const q = (o: Record<string, string>) => `/api/oauth/authorize?${new URLSearchParams(o)}`;

  it("describes the client and the scopes", async () => {
    const res = await app.request(q(AUTH_QUERY));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      client: { name: "Claude", redirectHost: "claude.ai" },
      scopes: [...ALLOWED_SCOPES],
    });
  });

  it("never offers a redirect for an unknown client or an unregistered redirect", async () => {
    m.getClient.mockResolvedValueOnce(null);
    let body = await (await app.request(q(AUTH_QUERY))).json();
    expect(body.error).toBe("invalid_client");
    expect(body.redirect_to).toBeNull();

    body = await (await app.request(q({ ...AUTH_QUERY, redirect_uri: "https://evil.example/cb" }))).json();
    expect(body.error).toBe("invalid_request");
    expect(body.redirect_to).toBeNull();
  });

  it.each([
    [{ response_type: "token" }, "unsupported_response_type"],
    [{ code_challenge: "" }, "invalid_request"],
    [{ code_challenge_method: "plain" }, "invalid_request"],
    [{ resource: "https://evil.example/api/mcp" }, "invalid_target"],
    [{ scope: "entries:write root" }, "invalid_scope"],
  ])("sends %j back to the client as %s", async (patch, error) => {
    const res = await app.request(q({ ...AUTH_QUERY, ...patch }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe(error);
    const back = new URL(body.redirect_to);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("error")).toBe(error);
    expect(back.searchParams.get("state")).toBe("st-1");
  });
});

describe("POST /authorize (the owner's answer)", () => {
  const JWT = { "X-Test-User": "u1" };

  it("needs a signed-in browser session", async () => {
    expect((await post("/api/oauth/authorize", { ...AUTH_QUERY, decision: "allow" })).status).toBe(401);
    const pat = await post("/api/oauth/authorize", { ...AUTH_QUERY, decision: "allow" }, { "X-Test-User": "u1", "X-Test-Scopes": "entries:write" });
    expect(pat.status).toBe(403);
    expect(m.createAuthCode).not.toHaveBeenCalled();
  });

  it("allow stores a hashed one-time code and redirects with it, the state and iss", async () => {
    const res = await post("/api/oauth/authorize", { ...AUTH_QUERY, decision: "allow" }, JWT);
    expect(res.status).toBe(200);
    const back = new URL((await res.json()).redirect_to);
    const code = back.searchParams.get("code")!;
    expect(code).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(back.searchParams.get("state")).toBe("st-1");
    expect(back.searchParams.get("iss")).toBe("https://shanejli.com");
    const saved = m.createAuthCode.mock.calls[0][0];
    expect(saved).toMatchObject({
      codeHash: sha(code),
      clientId: CLIENT_ID,
      userId: "u1",
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      scopes: [...ALLOWED_SCOPES],
      resource: "https://shanejli.com/api/mcp",
    });
    expect(saved.expiresAt.getTime() - Date.now()).toBeGreaterThan(4 * 60 * 1000);
  });

  it("deny redirects with access_denied and stores nothing", async () => {
    const res = await post("/api/oauth/authorize", { ...AUTH_QUERY, decision: "deny" }, JWT);
    const back = new URL((await res.json()).redirect_to);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("st-1");
    expect(m.createAuthCode).not.toHaveBeenCalled();
  });

  it("re-checks the request: a tampered redirect gets no code", async () => {
    const res = await post("/api/oauth/authorize", { ...AUTH_QUERY, redirect_uri: "https://evil.example/cb", decision: "allow" }, JWT);
    expect(res.status).toBe(400);
    expect((await res.json()).redirect_to).toBeNull();
    expect(m.createAuthCode).not.toHaveBeenCalled();
  });
});

describe("POST /token", () => {
  const grant = {
    codeHash: sha("the-code"),
    clientId: CLIENT_ID,
    userId: "u1",
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    scopes: ["entries:write", "humor:write"],
    resource: null,
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
  };
  const good = {
    grant_type: "authorization_code",
    code: "the-code",
    code_verifier: VERIFIER,
    redirect_uri: REDIRECT,
    client_id: CLIENT_ID,
  };

  beforeEach(() => {
    m.consumeAuthCode.mockResolvedValue(grant);
    m.mintToken.mockResolvedValue({ raw: "pat_minted", id: "t1" });
  });

  it("trades a code and verifier for a scoped PAT named after the client", async () => {
    const res = await tokenForm(good);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ access_token: "pat_minted", token_type: "Bearer", scope: "entries:write humor:write" });
    expect(m.consumeAuthCode).toHaveBeenCalledWith(sha("the-code"));
    expect(m.mintToken).toHaveBeenCalledWith("u1", "Claude (connector)", ["entries:write", "humor:write"]);
  });

  it("accepts a JSON body too", async () => {
    expect((await post("/api/oauth/token", good)).status).toBe(200);
  });

  it("holds each field to a length, before anything is looked up", async () => {
    for (const field of ["client_id", "redirect_uri", "resource", "scope", "client_secret", "code", "code_verifier"]) {
      const res = await tokenForm({ ...good, [field]: "a".repeat(2001) });
      expect(res.status, field).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_request", error_description: `${field} is too long.` });
    }
    expect(m.getClient).not.toHaveBeenCalled();
    expect((await tokenForm({ ...good, resource: "https://shanejli.com/api/mcp///" })).status).toBe(200);
  });

  it("limits token requests per address", async () => {
    const from = (ip: string) => post("/api/oauth/token", good, { "X-Forwarded-For": ip });
    for (let i = 0; i < 60; i++) expect((await from("203.0.113.9")).status).toBe(200);
    const refused = await from("203.0.113.9");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("60");
    expect((await from("203.0.113.10")).status).toBe(200);
  });

  it("refuses a used, expired or unknown code", async () => {
    m.consumeAuthCode.mockResolvedValue(null);
    const res = await tokenForm(good);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_grant");
    expect(m.mintToken).not.toHaveBeenCalled();
  });

  it.each([
    [{ code_verifier: VERIFIER.slice(0, -1) + "Y" }, "invalid_grant"],
    [{ redirect_uri: "https://claude.ai/other" }, "invalid_grant"],
    [{ grant_type: "refresh_token" }, "unsupported_grant_type"],
    [{ code: "" }, "invalid_request"],
    [{ resource: "https://evil.example/api/mcp" }, "invalid_target"],
  ])("refuses %j with %s and mints nothing", async (patch, error) => {
    const res = await tokenForm({ ...good, ...patch });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(error);
    expect(m.mintToken).not.toHaveBeenCalled();
  });

  it("refuses a code issued to another client", async () => {
    m.consumeAuthCode.mockResolvedValue({ ...grant, clientId: "33333333-3333-4333-8333-333333333333" });
    expect((await tokenForm(good)).status).toBe(400);
    expect(m.mintToken).not.toHaveBeenCalled();
  });

  it("refuses an unknown client with 401", async () => {
    m.getClient.mockResolvedValue(null);
    const res = await tokenForm(good);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("invalid_client");
    expect(m.consumeAuthCode).not.toHaveBeenCalled();
  });

  describe("confidential client", () => {
    beforeEach(() => m.getClient.mockResolvedValue({ ...publicClient, secretHash: sha("s3cret") }));

    it("authenticates with client_secret_post", async () => {
      expect((await tokenForm({ ...good, client_secret: "s3cret" })).status).toBe(200);
    });

    it("authenticates with client_secret_basic", async () => {
      const { client_id: _id, ...rest } = good;
      const basic = Buffer.from(`${CLIENT_ID}:s3cret`).toString("base64");
      expect((await tokenForm(rest, { Authorization: `Basic ${basic}` })).status).toBe(200);
    });

    it("refuses a missing or wrong secret before spending the code", async () => {
      expect((await tokenForm(good)).status).toBe(401);
      expect((await tokenForm({ ...good, client_secret: "nope" })).status).toBe(401);
      expect(m.consumeAuthCode).not.toHaveBeenCalled();
    });
  });
});
