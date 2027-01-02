import { expectLinear } from "../../helpers/growth";
import { describe, it, expect } from "vitest";
import {
  authorizationServerMetadata,
  parseScopes,
  pkceMatches,
  protectedResourceMetadata,
  redirectMatches,
  registrableRedirect,
  resourceAllowed,
  s256,
  withParams,
} from "@/modules/oauth/core";
import { ALLOWED_SCOPES } from "@/modules/auth/scopes";

describe("metadata", () => {
  it("names the MCP endpoint on shanejli.com as the resource and the site as its server", () => {
    const prm = protectedResourceMetadata();
    expect(prm.resource).toBe("https://shanejli.com/api/mcp");
    expect(prm.authorization_servers).toEqual(["https://shanejli.com"]);
  });

  it("advertises registration, PKCE S256 and the frontend authorize page", () => {
    const as = authorizationServerMetadata();
    expect(as.issuer).toBe("https://shanejli.com");
    expect(as.authorization_endpoint).toBe("https://shanejli.com/oauth/authorize");
    expect(as.token_endpoint).toBe("https://shanejli.com/api/oauth/token");
    expect(as.registration_endpoint).toBe("https://shanejli.com/api/oauth/register");
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.scopes_supported).toEqual([...ALLOWED_SCOPES]);
  });
});

describe("registrableRedirect", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
    "http://localhost:33418/callback",
    "http://127.0.0.1/callback",
    "http://[::1]:8000/cb",
  ])("accepts %s", (u) => expect(registrableRedirect(u)).toBe(true));

  it.each([
    "http://evil.example/cb",
    "https://claude.ai/cb#frag",
    "https://user:pw@claude.ai/cb",
    "myapp://callback",
    "javascript:alert(1)",
    "not a url",
  ])("refuses %s", (u) => expect(registrableRedirect(u)).toBe(false));
});

describe("redirectMatches", () => {
  const reg = ["https://claude.ai/api/mcp/auth_callback", "http://localhost:5000/callback"];

  it("matches a registered URI exactly", () => {
    expect(redirectMatches(reg, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
  });

  it("lets a loopback redirect change port, nothing else", () => {
    expect(redirectMatches(reg, "http://localhost:61234/callback")).toBe(true);
    expect(redirectMatches(reg, "http://localhost:61234/other")).toBe(false);
    expect(redirectMatches(reg, "http://127.0.0.1:5000/callback")).toBe(false);
  });

  it("refuses anything else, including near misses on https", () => {
    expect(redirectMatches(reg, "https://claude.ai/api/mcp/auth_callback/")).toBe(false);
    expect(redirectMatches(reg, "https://claude.ai.evil.example/api/mcp/auth_callback")).toBe(false);
    expect(redirectMatches(reg, "https://claude.ai/api/mcp/auth_callback?x=1")).toBe(false);
  });
});

describe("PKCE", () => {
  // RFC 7636 appendix B.
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  it("computes the RFC 7636 example", () => expect(s256(verifier)).toBe(challenge));
  it("matches the right verifier", () => expect(pkceMatches(verifier, challenge)).toBe(true));
  it("refuses a wrong or malformed verifier", () => {
    expect(pkceMatches(verifier.slice(0, -1) + "Y", challenge)).toBe(false);
    expect(pkceMatches("short", challenge)).toBe(false);
  });
});

describe("parseScopes", () => {
  it("grants every scope when none is asked for", () => {
    expect(parseScopes(undefined)).toEqual([...ALLOWED_SCOPES]);
    expect(parseScopes("  ")).toEqual([...ALLOWED_SCOPES]);
  });
  it("grants the known scopes asked for, in canonical order, once each", () => {
    expect(parseScopes("humor:write entries:write humor:write")).toEqual(["entries:write", "humor:write"]);
  });
  it("refuses an unknown scope", () => {
    expect(parseScopes("entries:write admin")).toEqual({ unknown: ["admin"] });
  });
});

describe("resourceAllowed", () => {
  it.each([undefined, "", "https://shanejli.com/api/mcp", "https://shanejli.com/api/mcp/", "https://SHANEJLI.com/api/mcp", "https://shanejli.com"])(
    "accepts %s",
    (r) => expect(resourceAllowed(r)).toBe(true),
  );
  it.each(["https://evil.example/api/mcp", "https://shanejli.com/api/other", "nope"])("refuses %s", (r) =>
    expect(resourceAllowed(r)).toBe(false),
  );
});

it("reads a resource once, however long", async () => {
  await expectLinear((n) => resourceAllowed(`https://shanejli.com${"/".repeat(n)}a`));
});

describe("withParams", () => {
  it("keeps the redirect's own query and skips undefined values", () => {
    const u = new URL(withParams("https://x.example/cb?keep=1", { code: "c", state: undefined }));
    expect(u.searchParams.get("keep")).toBe("1");
    expect(u.searchParams.get("code")).toBe("c");
    expect(u.searchParams.has("state")).toBe(false);
  });
});
