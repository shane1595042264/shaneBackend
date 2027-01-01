// How much accounts other than the owner's may store in trip groups.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/db/client", () => ({ db: { execute } }));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: async (id: string) => id === "owner" }));

import {
  createWithinCap,
  MAX_GROUPS_PER_ACCOUNT,
  MAX_PHOTOS_PER_ACCOUNT,
  MAX_STRANGERS_BYTES,
  strangersStorageCap,
  uploadWithinCap,
} from "@/modules/trip-groups/storage-caps";

// The one row answers both kinds of question: a count and a size.
let n = 0;
let bytes = 0;
beforeEach(() => {
  n = 0;
  bytes = 0;
  execute.mockReset().mockImplementation(async () => ({ rows: [{ n, bytes }] }));
});

describe("caps on what an account keeps", () => {
  it("stops a burst of new groups at the limit", async () => {
    const save = async () => void n++;
    const made = await Promise.allSettled(Array.from({ length: 15 }, () => createWithinCap("ava", save)));
    expect(made.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_GROUPS_PER_ACCOUNT);
  });

  it("stops a burst of photos at the limit", async () => {
    const save = async () => void n++;
    const made = await Promise.allSettled(Array.from({ length: 30 }, () => uploadWithinCap("ava", 10, save)));
    expect(made.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_PHOTOS_PER_ACCOUNT);
  });

  it("refuses a photo that would not fit in everyone's share", async () => {
    bytes = MAX_STRANGERS_BYTES - 5;
    await expect(uploadWithinCap("ava", 6, async () => 1)).rejects.toMatchObject({ status: 507 });
    await expect(uploadWithinCap("ava", 5, async () => 1)).resolves.toBe(1);
  });

  it("does not hold the owner to any of it", async () => {
    n = 1000;
    bytes = MAX_STRANGERS_BYTES * 2;
    await expect(createWithinCap("owner", async () => 1)).resolves.toBe(1);
    await expect(uploadWithinCap("owner", 1e9, async () => 1)).resolves.toBe(1);
  });
});

describe("every trip-group write", () => {
  const app = new Hono<{ Variables: { userId: string } }>();
  app.use("*", async (c, next) => {
    c.set("userId", c.req.header("X-Test-User")!);
    await next();
  });
  app.use("*", strangersStorageCap);
  app.all("*", (c) => c.text("ok"));
  const send = async (method: string, path: string, user = "ava", body = "{}") =>
    (await app.request(path, { method, headers: { "X-Test-User": user }, body: /GET|DELETE/.test(method) ? undefined : body }))
      .status;

  it("is refused once the share is full, except what frees or stores nothing", async () => {
    bytes = MAX_STRANGERS_BYTES;
    expect(await send("POST", "/g/ideas")).toBe(507);
    expect(await send("PUT", "/g/itinerary")).toBe(507);
    expect(await send("PATCH", "/g/sections/1")).toBe(507);
    expect(await send("GET", "/g")).toBe(200);
    expect(await send("DELETE", "/g/itinerary/photos/1")).toBe(200);
    expect(await send("POST", "/g/join")).toBe(200);
    expect(await send("POST", "/g/ideas", "owner")).toBe(200);
  });

  it("has a bounded body", async () => {
    expect(await send("PUT", "/g/itinerary", "ava", "x".repeat(600 * 1024))).toBe(413);
    expect(await send("PUT", "/g/itinerary", "owner", "x".repeat(600 * 1024))).toBe(200);
  });
});
