import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { vocabWords } from "@/db/schema";

// Categories are stored trimmed and lowercase (owner request). The category is
// what /knowledge filters by and what makes a card a dance card, and an iPhone
// capitalizes the first letter of a text field: "Dance" saved as typed left
// the card out of the Dance filter and put a second Dance pill beside the
// first. So every write lowercases (categoryField on POST and PUT /entries,
// the classifier's answer for POST /notes and cards from notes), and every
// read compares categoryKey(), so a row written before this rule still
// matches. Prod held only lowercase categories when the rule came in, so
// nothing was migrated.

/** A category as it is stored and as a filter reads it: "  Dance " is "dance". */
export function normalizeCategory(category: string): string {
  return category.trim().toLowerCase();
}

/**
 * A category in a write's body, normalized as above. Lowercased before the
 * length check, so the bound holds for what is stored.
 */
export function categoryField(max: number) {
  return z.string().trim().toLowerCase().min(1).max(max);
}

/** The stored category the way reads compare it. Built per call: the route tests mock @/db/schema partially. */
export function categoryKey(): SQL<string> {
  return sql<string>`lower(trim(${vocabWords.category}))`;
}
