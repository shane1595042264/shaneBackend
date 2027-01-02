import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { ownerPage } from "@/db/schema";

/** What a caller may know about the document without reading it. */
export interface PageStamp {
  /** Of the stored text, as UTF-8 bytes. */
  size: number;
  sha256: string;
  updatedAt: Date;
}

// Worked out by the database from the row itself, so it is always true of what
// is stored and never of what somebody meant to store.
const stamp = {
  size: sql<number>`octet_length(convert_to(${ownerPage.html}, 'UTF8'))`.mapWith(Number),
  sha256: sql<string>`encode(sha256(convert_to(${ownerPage.html}, 'UTF8')), 'hex')`,
  updatedAt: ownerPage.updatedAt,
};

/** A database error can quote the row it refused, and errors are logged: keep only its code. */
async function quietly<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query;
  } catch (err) {
    throw new Error(`owner_page query failed (${(err as { code?: string }).code ?? "no code"})`);
  }
}

export async function checkPage(): Promise<PageStamp | null> {
  const [row] = await quietly(db.select(stamp).from(ownerPage));
  return row ?? null;
}

export async function readPage(): Promise<(PageStamp & { html: string }) | null> {
  const [row] = await quietly(db.select({ ...stamp, html: ownerPage.html }).from(ownerPage));
  return row ?? null;
}

/** One statement: the first document goes in, and any later one replaces it. */
export async function writePage(html: string): Promise<PageStamp> {
  const updatedAt = sql`now()`;
  const [row] = await quietly(
    db
      .insert(ownerPage)
      .values({ id: 1, html, updatedAt })
      .onConflictDoUpdate({ target: ownerPage.id, set: { html, updatedAt } })
      .returning(stamp),
  );
  return row;
}

/** Replaces the document only while it is still the one with this hash. Null when it is not. */
export async function replacePage(base: string, html: string): Promise<PageStamp | null> {
  const [row] = await quietly(
    db.update(ownerPage).set({ html, updatedAt: sql`now()` }).where(sql`${stamp.sha256} = ${base}`).returning(stamp),
  );
  return row ?? null;
}
