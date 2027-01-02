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

it.each(["/api/oauth/register", "/api/oauth/token", "/api/auth/google", "/api/mcp", "/api/courses", "/nowhere"])(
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
