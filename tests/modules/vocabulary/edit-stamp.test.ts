import { describe, it, expect } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { vocabEditStamp } from "@/modules/vocabulary/edit-stamp";

// SHAN-758: rendered with the real dialect, so the SQL the UPDATE carries is
// what these assert, not a mock's echo of it.
const dialect = new PgDialect();
const render = (set: Record<string, unknown>) => dialect.sqlToQuery(vocabEditStamp(set));

describe("vocabEditStamp", () => {
  it("stamps now() only when a written column differs from the stored one", () => {
    const q = render({ definition: "a fruit", pronunciation: null });
    expect(q.sql).toBe(
      'case when ("vocab_words"."definition" is distinct from $1 or "vocab_words"."pronunciation" is distinct from $2) then now() else "vocab_words"."updated_at" end'
    );
    expect(q.params).toEqual(["a fruit", null]);
  });

  it("compares jsonb columns as serialized jsonb", () => {
    const q = render({ labels: ["fruit"], memorizationLocations: ["Gym", "PMG"], longTermMemorized: false });
    expect(q.sql).toBe(
      'case when ("vocab_words"."labels" is distinct from $1::jsonb or "vocab_words"."memorization_locations" is distinct from $2::jsonb or "vocab_words"."long_term_memorized" is distinct from $3) then now() else "vocab_words"."updated_at" end'
    );
    expect(q.params).toEqual(['["fruit"]', '["Gym","PMG"]', false]);
  });

  it("compares a cleared jsonb column against SQL NULL", () => {
    expect(render({ labels: null }).params).toEqual([null]);
  });

  it("skips keys the edit does not write", () => {
    expect(render({ definition: "d", exampleSentence: undefined }).params).toEqual(["d"]);
  });

  it("keeps the stored stamp when the edit writes nothing", () => {
    expect(render({}).sql).toBe('"vocab_words"."updated_at"');
  });
});
