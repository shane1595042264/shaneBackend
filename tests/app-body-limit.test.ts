// The whole app refuses a large body from someone signed out before anything
// reads it, sent in one piece or in many.
import { expect, it, vi } from "vitest";

vi.mock("@/db/client", () => ({ getPool: vi.fn(), getDb: () => ({}), pool: { get: vi.fn() }, db: {} }));
vi.mock("@/cron/ingest", () => ({ ingestActivities: vi.fn() }));
vi.mock("@/modules/shared/llm", () => ({ generateText: vi.fn() }));

const { default: app } = await import("@/app");

const list = JSON.stringify({ redirect_uris: Array(50_000).fill(0) });
const inPieces = () =>
  new ReadableStream({
    start(c) {
      for (let i = 0; i < list.length; i += 16_384) c.enqueue(new TextEncoder().encode(list.slice(i, i + 16_384)));
      c.close();
    },
  });

it.each(["/api/oauth/register", "/api/oauth/token", "/api/auth/google", "/api/courses", "/nowhere"])(
  "%s",
  async (path) => {
    for (const body of [list, inPieces()]) {
      const res = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://shanejli.com" },
        body,
        duplex: "half",
      } as RequestInit);
      expect(res.status).toBe(413);
      expect((await res.json()).error).toContain("without signing in");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeTruthy();
    }
  },
);

it.each([undefined, "Bearer ran.out.token"])("the connector is told where to sign in, whatever it sends (%s)", async (token) => {
  const read = vi.fn();
  const body = new ReadableStream({ pull: (c) => (read(), c.error(new Error("read"))) }, { highWaterMark: 0 });
  const res = await app.request("/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": "9000000", ...(token ? { Authorization: token } : {}) },
    body,
    duplex: "half",
  } as RequestInit);
  expect(res.status).toBe(401);
  expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  expect(read).not.toHaveBeenCalled();
});

it("so is one that calls itself a form, where the route reads JSON anyway", async () => {
  for (const body of ["[".repeat(30_000), '{"redirect_uris":["\\u0000"]}']) {
    const res = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=x" },
      body,
    });
    expect(res.status).toBe(400);
  }
});

it("a body nested too deep is a 400 on every path, also one that does not exist", async () => {
  for (const path of ["/api/oauth/register", "/api/courses", "/nowhere"]) {
    const res = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "[".repeat(30_000) + "]".repeat(30_000),
    });
    expect(res.status).toBe(400);
  }
});
