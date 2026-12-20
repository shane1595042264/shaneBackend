import { sql } from "drizzle-orm";
import { vocabWords } from "@/db/schema";

// Dance cards (owner request). A dance card's definition is a reference video
// link and some notes, which nobody recites word for word: the owner dances
// the move from memory and says whether he nailed it. Recite deals them like
// any other card, but they are recorded through POST /entries/:id/dance, never
// graded through /recite.
//
// The category is the switch, set by hand in Quick add or the card editor. No
// model decides it: the note classifier only answers vocabulary, coding or
// general. Trimmed and in any casing, matching the frontend's isDanceCard.

export const DANCE_CATEGORY = "dance";

/** Whether a card with this category is danced rather than typed. */
export function isDanceCategory(category: string | null | undefined): boolean {
  return (category ?? "").trim().toLowerCase() === DANCE_CATEGORY;
}

/** The same test in SQL. Built per call, never at module scope: the route tests mock @/db/schema partially. */
export function isDanceSql() {
  return sql`lower(trim(${vocabWords.category})) = ${DANCE_CATEGORY}`;
}
