// The wheels routes are mounted at /api/wheels on the real app, behind real
// auth: an anonymous request is the auth 401, not the app's 404.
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

describe("/api/wheels is mounted", () => {
  it.each([
    ["GET", "/api/wheels"],
    ["GET", "/api/wheels/11111111-1111-4111-8111-111111111111"],
    ["POST", "/api/wheels"],
    ["PATCH", "/api/wheels/11111111-1111-4111-8111-111111111111"],
    ["DELETE", "/api/wheels/11111111-1111-4111-8111-111111111111"],
  ])("%s %s answers 401 without a token", async (method, path) => {
    const res = await app.request(path, { method });
    expect(res.status).toBe(401);
  });
});
