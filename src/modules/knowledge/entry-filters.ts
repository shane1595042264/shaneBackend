import { ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { vocabWords } from "@/db/schema";
import { likeContains } from "@/modules/shared/like";
import { categoryKey, normalizeCategory } from "./category";

// The card filters GET /entries browses with, shared with the recite deck
// (owner request) so the list on /knowledge and the deck recite deals from it
// can never disagree about which cards a filter means. The search and place
// filters moved here unchanged from GET /entries. Each helper builds its SQL
// per call, never at module scope: the route tests mock @/db/schema partially.

/**
 * `?category=` and the deck's `categories`: any of them, in any casing and
 * padding. "Dance" and "dance" are one category (category.ts).
 */
export function inCategories(categories: readonly string[]): SQL {
  return inArray(categoryKey(), [...new Set(categories.map(normalizeCategory))]);
}

/** `?search=`: the term anywhere in the card's text columns or its labels. */
export function matchesSearch(search: string): SQL {
  // SHAN-545: escaped, not interpolated. Wrapping the raw term in percent
  // signs made a search for "_" or "%" match every row in the table.
  const pattern = likeContains(search);
  return or(
    ilike(vocabWords.word, pattern),
    ilike(vocabWords.definition, pattern),
    ilike(vocabWords.exampleSentence, pattern),
    ilike(vocabWords.pronunciation, pattern),
    ilike(vocabWords.partOfSpeech, pattern),
    ilike(vocabWords.language, pattern),
    sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${vocabWords.labels}) AS lbl WHERE lbl ILIKE ${pattern})`
  )!;
}

/** `?location=` (SHAN-485): cards memorized at this place. */
export function memorizedAt(location: string): SQL {
  // Membership test over the jsonb array rather than containment (@>) so the
  // match can be case-insensitive — locations are free text and the same place
  // gets typed "Cafe" and "cafe" across sessions.
  return sql`EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(coalesce(${vocabWords.memorizationLocations}, '[]'::jsonb)) AS loc
    WHERE lower(loc) = lower(${location})
  )`;
}

/** `?excludeLocation=` (SHAN-555): cards not yet memorized at this place. */
export function notMemorizedAt(location: string): SQL {
  // Same case-insensitive membership test, negated. coalesce() keeps cards
  // with a NULL array in the result: never memorized anywhere means not
  // memorized here either.
  return sql`NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(coalesce(${vocabWords.memorizationLocations}, '[]'::jsonb)) AS loc
    WHERE lower(loc) = lower(${location})
  )`;
}
