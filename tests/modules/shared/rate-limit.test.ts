import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import {
  createPATRateLimit,
  createPaidRateLimit,
  __resetRateLimitBuckets,
} from "@/modules/shared/rate-limit";

beforeEach(() => {
  __resetRateLimitBuckets();
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function buildApp(opts: { limitPerMinute: number; bucket: string }) {
  const app = new Hono<{ Variables: { tokenId: string | null } }>();
  app.use("*", async (c, next) => {
    c.set("tokenId", c.req.header("X-Test-Token") ?? null);
    await next();
  });
  app.use("*", createPATRateLimit(opts));
  app.get("/ping", (c) => c.text("ok"));
  return app;
}

describe("createPATRateLimit", () => {
  it("allows requests with no tokenId (JWT/anon) through without counting", async () => {
    const app = buildApp({ limitPerMinute: 2, bucket: "jwt-bypass" });
    for (let i = 0; i < 5; i++) {
      const res = await app.request("/ping");
      expect(res.status).toBe(200);
    }
  });

  it("counts PAT requests and 429s once limit is exceeded", async () => {
    const app = buildApp({ limitPerMinute: 2, bucket: "pat-limit" });
    const headers = { "X-Test-Token": "pat-abc" };
    const r1 = await app.request("/ping", { headers });
    const r2 = await app.request("/ping", { headers });
    const r3 = await app.request("/ping", { headers });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("Retry-After")).toBe("60");
  });

  it("isolates buckets so single + batch don't share counters", async () => {
    const single = buildApp({ limitPerMinute: 1, bucket: "single-bucket" });
    const batch = buildApp({ limitPerMinute: 1, bucket: "batch-bucket" });
    const headers = { "X-Test-Token": "pat-xyz" };
    expect((await single.request("/ping", { headers })).status).toBe(200);
    expect((await batch.request("/ping", { headers })).status).toBe(200);
    expect((await single.request("/ping", { headers })).status).toBe(429);
    expect((await batch.request("/ping", { headers })).status).toBe(429);
  });

  it("isolates buckets per tokenId so one client doesn't lock out another", async () => {
    const app = buildApp({ limitPerMinute: 1, bucket: "per-token" });
    const a = { "X-Test-Token": "pat-alpha" };
    const b = { "X-Test-Token": "pat-beta" };
    expect((await app.request("/ping", { headers: a })).status).toBe(200);
    expect((await app.request("/ping", { headers: b })).status).toBe(200);
    expect((await app.request("/ping", { headers: a })).status).toBe(429);
    expect((await app.request("/ping", { headers: b })).status).toBe(429);
  });

  it("resets counters after the 60-second window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-16T17:00:00Z"));
    const app = buildApp({ limitPerMinute: 1, bucket: "window-test" });
    const headers = { "X-Test-Token": "pat-time" };
    expect((await app.request("/ping", { headers })).status).toBe(200);
    expect((await app.request("/ping", { headers })).status).toBe(429);
    vi.setSystemTime(new Date("2026-05-16T17:01:01Z"));
    expect((await app.request("/ping", { headers })).status).toBe(200);
  });
});

describe("createPaidRateLimit", () => {
  function paidApp(opts: { limitPerMinute: number; limitPerDay: number }) {
    const app = new Hono<{ Variables: { userId: string | null } }>();
    app.use("*", async (c, next) => {
      c.set("userId", c.req.header("X-Test-User") ?? null);
      await next();
    });
    app.use("*", createPaidRateLimit({ bucket: "paid-test", ...opts }));
    app.get("/ping", (c) => c.text("ok"));
    return (user?: string) => app.request("/ping", { headers: user ? { "X-Test-User": user } : {} });
  }

  it("counts an account by the minute, then lets it back in", async () => {
    vi.useFakeTimers();
    const ping = paidApp({ limitPerMinute: 2, limitPerDay: 10 });
    await ping("ava");
    await ping("ava");
    const blocked = await ping("ava");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("60");
    expect((await ping("ben")).status).toBe(200);
    vi.advanceTimersByTime(60_000);
    expect((await ping("ava")).status).toBe(200);
  });

  it("holds the day's limit across minutes, and a refused call costs nothing", async () => {
    vi.useFakeTimers();
    const ping = paidApp({ limitPerMinute: 2, limitPerDay: 3 });
    await ping("ava");
    await ping("ava");
    expect((await ping("ava")).status).toBe(429); // the minute, not counted
    vi.advanceTimersByTime(60_000);
    expect((await ping("ava")).status).toBe(200);
    const blocked = await ping("ava");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(80_000);
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect((await ping("ava")).status).toBe(200);
  });

  it("refuses a caller with no account", async () => {
    expect((await paidApp({ limitPerMinute: 2, limitPerDay: 3 })()).status).toBe(401);
  });
});
