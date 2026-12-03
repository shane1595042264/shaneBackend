import { or, sql, type SQL } from "drizzle-orm";
import { vocabWords } from "@/db/schema";

// jsonb columns a card edit can write. drizzle expands a bare array param
// into a list, so these are compared as serialized jsonb.
const JSONB_COLUMNS = new Set(["labels", "memorizationLocations"]);

/**
 * SHAN-758: the updatedAt value for a card edit's SET, for both PUT
 * /api/knowledge/entries/:id and PUT /api/vocabulary/words/:id.
 *
 * The knowledge editor writes the whole form back on Save, so a card opened
 * and saved untouched (or an agent re-sending the stored fields, or a
 * location delta adding a place the card already has) was stamped as edited
 * now. updatedAt dates the /knowledge and /vocabulary sitemap entries and
 * orders GET /api/knowledge/terms, so it must only move on a real change.
 * now() only when a written column is distinct from the stored one, decided
 * inside the UPDATE as in updateTripBySlug (SHAN-757), so there is no
 * read-then-write window.
 */
export function vocabEditStamp(set: Record<string, unknown>): SQL {
  const columns = vocabWords as unknown as Record<string, unknown>;
  const changed: SQL[] = [];
  for (const [key, value] of Object.entries(set)) {
    if (value === undefined) continue;
    const col = columns[key];
    changed.push(
      JSONB_COLUMNS.has(key)
        ? sql`${col} is distinct from ${value === null ? null : JSON.stringify(value)}::jsonb`
        : sql`${col} is distinct from ${value}`
    );
  }
  return changed.length
    ? sql`case when ${or(...changed)} then now() else ${vocabWords.updatedAt} end`
    : sql`${vocabWords.updatedAt}`;
}
