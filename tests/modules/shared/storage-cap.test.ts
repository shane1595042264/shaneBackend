// What accounts other than the owner's may store, in front of every route.
import { it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const m = vi.hoisted(() => ({ total: 0, mine: 0, measured: 0, known: true }));
vi.mock("@/modules/auth/middleware", () => ({ resolveAuth: async (h?: string) => ({ userId: (m.known && h) || null }) }));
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

it("takes only a small body from someone signed out, on every route and method", async () => {
  const KB64 = 64 * 1024;
  for (const path of ["/api/auth/google", "/api/trip-groups/rome/join", "/nowhere"]) {
    expect(await send("POST", path, null, KB64)).toBe(200);
    expect(await send("POST", path, null, KB64 + 1)).toBe(413);
    expect(await send("POST", path, null, KB64 + 1, upload)).toBe(413);
  }
  const withBody = (method: string, body: BodyInit) =>
    app.request("/api/x", { method, body, duplex: "half" } as RequestInit);
  expect((await withBody("DELETE", "x".repeat(KB64 + 1))).status).toBe(413);
  // No Content-Length to go by.
  const pieces = new ReadableStream({
    start(c) {
      for (let i = 0; i < 9; i++) c.enqueue(new Uint8Array(8 * 1024).fill(32));
      c.close();
    },
  });
  expect((await withBody("POST", pieces)).status).toBe(413);
});

it("bounds what an account sends to a route that stores nothing", async () => {
  expect(await send("POST", "/api/courses/content/validate", "ava", MB)).toBe(200);
  expect(await send("POST", "/api/courses/content/validate", "ava", MB + 1)).toBe(413);
  expect(await send("POST", "/api/courses/content/validate", "owner", MB + 1)).toBe(200);
});

it("gives the room of an upload to an upload only", async () => {
  const as = (type: string) => send("POST", "/api/courses", "ava", 2 * MB, { "Content-Type": type });
  expect(await as("Multipart/Form-Data; boundary=x")).toBe(200);
  expect(await as("application/json; x=multipart/form-data")).toBe(413);
  expect(await as("text/plain, multipart/form-data")).toBe(413);
});

it("speaks of saving only where something is saved", async () => {
  const error = async (method: string, path: string) =>
    (await (await app.request(path, { method, headers: { Authorization: "ava" }, body: "x".repeat(MB + 1) })).json()).error;
  expect(await error("POST", "/api/courses")).toBe("That is too large to save");
  for (const [method, path] of [["POST", "/api/courses/content/validate"], ["DELETE", "/api/courses/1"]]) {
    expect(await error(method, path)).toBe("That is too large to send");
  }
});

it("refuses by the stated length, without reading", async () => {
  const read = vi.fn();
  for (const [user, length] of [[null, 64 * 1024 + 1], ["ava", MB + 1]] as const) {
    const body = new ReadableStream({ pull: (c) => (read(), c.error(new Error("read"))) }, { highWaterMark: 0 });
    expect(
      (
        await app.request("/api/courses", {
          method: "POST",
          headers: { "Content-Length": String(length), ...(user ? { Authorization: user } : {}) },
          body,
          duplex: "half",
        } as RequestInit)
      ).status,
    ).toBe(413);
  }
  expect(read).not.toHaveBeenCalled();
});

it("lets the chat import's own token send a batch", async () => {
  vi.stubEnv("WECHAT_INGEST_TOKEN", "machine");
  const as = (Authorization: string) => send("POST", "/api/integrations/wechat/messages", null, MB, { Authorization });
  // This file's stand-in for resolveAuth takes any header for an account.
  m.known = false;
  expect(await as("Bearer machine")).toBe(200);
  expect(await as("Bearer other")).toBe(401);
  m.known = true;
  vi.unstubAllEnvs();
});

it("never measures or refuses the owner, or someone signed out", async () => {
  m.total = MAX_STORED_BY_OTHERS * 2;
  expect(await send("PUT", "/api/blog/posts", "owner", 8 * MB)).toBe(200);
  expect(await send("POST", "/api/auth/google", null)).toBe(200);
  expect(m.measured).toBe(0);
});
