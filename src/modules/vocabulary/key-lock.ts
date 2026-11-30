import { sql } from "drizzle-orm";
import { db } from "@/db/client";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * SHAN-753: the knowledge and vocabulary creates answer 409 for a word that
 * already exists, but vocab_words has no unique key to back that (POST
 * /knowledge/notes stores same-key cards on purpose, one word from two
 * books). The check was a plain SELECT, then seconds of AI enrichment, then
 * the INSERT, so two overlapping creates of one word both read "no duplicate"
 * and both stored a card. Re-checking and writing inside this
 * transaction-scoped advisory lock makes the waiter see the first card
 * committed. Both modules and both PUT renames key on (language, word), the
 * coarser of their two duplicate rules, so they all serialize against each
 * other. Never hold it across an LLM call.
 */
export async function withVocabKeyLock<T>(
  word: string,
  language: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const key = `vocab-words:${JSON.stringify([language, word])}`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    return fn(tx);
  });
}
