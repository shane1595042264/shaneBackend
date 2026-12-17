// The OAuth discovery documents and endpoints are reachable on the real app,
// and the MCP endpoint's 401 points a client at them: that pointer is what
// Claude's custom connector follows to find the sign-in.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/db/client", () => ({
  getPool: vi.fn(),
  getDb: () => ({}),
  pool: { get: vi.fn() },
  db: {},
}));
vi.mock("@/cron/ingest", () => ({ ingestActivities: vi.fn() }));
vi.mock("@/modules/shared/llm", () => ({ generateText: vi.fn() }));

const { default: app } = await import("@/app");

describe("MCP sign-in is wired into the app", () => {
  it("an anonymous MCP call gets a 401 that names the resource metadata", async () => {
    const res = await app.request("/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      'Bearer realm="shanejli.com", resource_metadata="https://shanejli.com/.well-known/oauth-protected-resource/api/mcp"',
    );
  });

  it.each([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
    "/.well-known/oauth-authorization-server",
  ])("serves %s", async (p) => {
    const res = await app.request(p);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
  });

  it("answers a browser preflight for the token endpoint", async () => {
    const res = await app.request("/api/oauth/token", {
      method: "OPTIONS",
      headers: { Origin: "https://claude.ai", "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeTruthy();
  });

  it("a token request with no grant is an OAuth error, not the app's 404", async () => {
    const res = await app.request("/api/oauth/token", { method: "POST" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("unsupported_grant_type");
  });
});
