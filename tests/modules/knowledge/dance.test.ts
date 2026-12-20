import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { DANCE_CATEGORY, isDanceCategory, isDanceSql } from "@/modules/knowledge/dance";

// Owner request: a dance card is any card whose category is "dance", trimmed
// and in any casing. Recite deals it (SQL) and routes its mark (JS) by the same
// rule, so the two are pinned side by side.

describe("isDanceCategory", () => {
  it("is true for dance in any casing, padded or not", () => {
    for (const category of ["dance", "Dance", " dance ", "DANCE"]) {
      expect(isDanceCategory(category)).toBe(true);
    }
  });

  it("is false for anything else, near misses included", () => {
    for (const category of ["dancing", "dance battle", "", "   ", null, undefined]) {
      expect(isDanceCategory(category)).toBe(false);
    }
  });
});

describe("isDanceSql", () => {
  it("runs the same trimmed, case-insensitive test in SQL", () => {
    const q = new PgDialect().sqlToQuery(isDanceSql());
    expect(q.sql).toBe('lower(trim("vocab_words"."category")) = $1');
    expect(q.params).toEqual([DANCE_CATEGORY]);
  });
});
