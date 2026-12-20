import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { categoryField, categoryKey, normalizeCategory } from "@/modules/knowledge/category";
import { inCategories } from "@/modules/knowledge/entry-filters";

// Owner request: an iPhone capitalizes the first letter of the Category field,
// and "Dance" saved as typed fell out of the Dance filter. Categories are
// stored lowercase and every read compares them lowercase, so these pin both
// halves against the real SQL.

const render = (q: Parameters<PgDialect["sqlToQuery"]>[0]) => new PgDialect().sqlToQuery(q);

describe("normalizeCategory", () => {
  it("trims and lowercases", () => {
    expect(normalizeCategory("  Dance ")).toBe("dance");
    expect(normalizeCategory("DANCE")).toBe("dance");
    expect(normalizeCategory("coding")).toBe("coding");
  });
});

describe("categoryField", () => {
  it("stores what it is given trimmed and lowercase", () => {
    expect(categoryField(100).parse(" Dance ")).toBe("dance");
  });

  it("rejects a blank category and bounds the stored length", () => {
    expect(categoryField(100).safeParse("   ").success).toBe(false);
    expect(categoryField(5).safeParse(" DANCE ").success).toBe(true);
    expect(categoryField(5).safeParse("Dances").success).toBe(false);
  });
});

describe("categoryKey", () => {
  it("is the stored category trimmed and lowercased", () => {
    expect(render(categoryKey()).sql).toBe('lower(trim("vocab_words"."category"))');
  });
});

describe("inCategories", () => {
  it("matches the lowercased column against the lowercased filter", () => {
    const q = render(inCategories(["Dance"]));
    expect(q.sql).toBe('lower(trim("vocab_words"."category")) in ($1)');
    expect(q.params).toEqual(["dance"]);
  });

  it("sends a category once however many casings name it", () => {
    const q = render(inCategories(["Dance", " dance ", "Coding"]));
    expect(q.sql).toBe('lower(trim("vocab_words"."category")) in ($1, $2)');
    expect(q.params).toEqual(["dance", "coding"]);
  });
});
