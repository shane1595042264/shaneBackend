// What accounts other than the owner's may store, in front of every route.
import { it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const m = vi.hoisted(() => ({ total: 0, mine: 0, measured: 0 }));
vi.mock("@/modules/auth/middleware", () => ({ resolveAuth: async (h?: string) => ({ userId: h ?? null }) }));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: async (id: string) => id === "owner" }));
vi.mock("@/modules/shared/stored-by-others", () => ({
  storedByOthers: async () => (m.measured++, { total: m.total, byAccount: new Map([["ava", m.mine]]) }),
}));

import { MAX_STORED_BY_ONE, MAX_STORED_BY_OTHERS, storageCap } from "@/modules/shared/storage-cap";

const MB = 1024 * 1024;
const app = new Hono();
app.use("*", storageCap);
app.all("*", async (c) => {
  const size = (await c.req.arrayBuffer()).byteLength;
  await new Promise((done) => setTimeout(done, 5));
  m.total += size;
  m.mine += size;
  return c.text("ok");
});
const send = async (method: string, path: string, user: string | null = "ava", size = 2, headers = {}) =>
  (
    await app.request(path, {
      method,
      headers: { ...(user ? { Authorization: user } : {}), ...headers },
      body: /GET|DELETE/.test(method) ? undefined : "x".repeat(size),
    })
  ).status;
const upload = { "Content-Type": "multipart/form-data; boundary=x" };

beforeEach(() => Object.assign(m, { total: 0, mine: 0, measured: 0 }));

it("refuses every kind of write once everyone's space is full, whatever the route", async () => {
  m.total = MAX_STORED_BY_OTHERS;
  for (const method of ["POST", "PUT", "PATCH"]) expect(await send(method, "/api/a-module-added-later")).toBe(507);
});

it("still lets an account read, delete, and do what stores nothing", async () => {
  m.total = MAX_STORED_BY_OTHERS;
  expect(await send("GET", "/api/courses")).toBe(200);
  expect(await send("DELETE", "/api/courses/1")).toBe(200);
  expect(await send("POST", "/api/trip-groups/rome/join")).toBe(200);
  expect(await send("POST", "/api/courses/content/validate")).toBe(200);
});

it("stops one account before it takes everyone's space", async () => {
  m.total = m.mine = MAX_STORED_BY_ONE;
  expect(await send("POST", "/api/tea-entries")).toBe(507);
  expect(await send("POST", "/api/tea-entries", "ben")).toBe(200);
});

it("counts what is arriving, so a burst cannot share the last of the space", async () => {
  m.total = MAX_STORED_BY_OTHERS - 12 * MB;
  const all = await Promise.all(Array.from({ length: 20 }, () => send("PUT", "/api/courses/1/cover", "ava", 5 * MB, upload)));
  expect(all.filter((s) => s === 200).length).toBeGreaterThan(0);
  expect(m.total).toBeLessThanOrEqual(MAX_STORED_BY_OTHERS);
});

it("bounds a body: 1 MB of text, 6 MB for an upload", async () => {
  expect(await send("PUT", "/api/courses/1/content", "ava", MB + 1)).toBe(413);
  expect(await send("PUT", "/api/courses/1/cover", "ava", 5 * MB, upload)).toBe(200);
  expect(await send("PUT", "/api/courses/1/cover", "ava", 6 * MB + 1, upload)).toBe(413);
});

it("never measures or refuses the owner, or someone signed out", async () => {
  m.total = MAX_STORED_BY_OTHERS * 2;
  expect(await send("PUT", "/api/blog/posts", "owner", 8 * MB)).toBe(200);
  expect(await send("POST", "/api/auth/google", null)).toBe(200);
  expect(m.measured).toBe(0);
});
