import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

// A real Postgres, in this process, with the table as the migration makes it.
const { pg } = vi.hoisted(() => ({ pg: {} as { db: PGlite } }));
vi.mock("@/db/client", () => ({
  get db() {
    return drizzle(pg.db);
  },
}));
const { checkPage, readPage, replacePage, writePage } = await import("@/modules/jays-room/repo");

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const FIRST = "<p>\r\n\u6f22\u5b57 \u{1F600} $1</p>";

beforeAll(async () => {
  pg.db = await PGlite.create();
  await pg.db.exec(readFileSync("drizzle/0061_absurd_namora.sql", "utf8"));
}, 60_000);
afterAll(() => pg.db.close());
beforeEach(async () => {
  await pg.db.exec("delete from owner_page");
});

it("keeps one row, whatever is written", async () => {
  expect(await checkPage()).toBeNull();
  await writePage("old");
  const stamp = await writePage(FIRST);
  expect(stamp).toMatchObject({ sha256: sha(FIRST), size: Buffer.byteLength(FIRST) });
  expect(await readPage()).toEqual({ ...stamp, html: FIRST });
  expect((await pg.db.query("select id from owner_page")).rows).toEqual([{ id: 1 }]);
  await expect(pg.db.query("insert into owner_page (id, html) values (2, 'x')")).rejects.toThrow("owner_page_one_row");
});

it("replaces the document it was given the hash of, and no other", async () => {
  expect(await replacePage(sha(FIRST), "new")).toBeNull();
  await writePage(FIRST);
  expect(await replacePage(sha("another"), "new")).toBeNull();
  expect(await readPage()).toMatchObject({ html: FIRST });
  expect(await replacePage(sha(FIRST), "new")).toMatchObject({ sha256: sha("new"), size: 3 });
  expect(await readPage()).toMatchObject({ html: "new" });
});

it("lets one of two writes from the same document in", async () => {
  await writePage(FIRST);
  const stored = await Promise.all([replacePage(sha(FIRST), "one"), replacePage(sha(FIRST), "two")]);
  expect(stored.filter(Boolean)).toHaveLength(1);
  expect((await readPage())?.sha256).toBe(stored.find(Boolean)?.sha256);
});
