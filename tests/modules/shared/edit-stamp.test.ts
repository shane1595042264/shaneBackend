import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { stampIfAnyChanged, stampIfChanged } from "@/modules/shared/edit-stamp";
import { journalComments, practiceSettings, trainingPlans } from "@/db/schema";

const dialect = new PgDialect();

// SHAN-747: the mocked-drizzle repo tests cannot tell whether this compiles to
// the SQL we mean, so compile it for real.
describe("stampIfChanged", () => {
  it("keeps the old stamp unless the stored content differs from the new text", () => {
    const q = dialect.sqlToQuery(
      stampIfChanged(journalComments.content, "new text", journalComments.editedAt),
    );
    expect(q.sql).toBe(
      'case when "journal_comments"."content" is distinct from $1 then now() else "journal_comments"."edited_at" end',
    );
    expect(q.params).toEqual(["new text"]);
  });
});

// SHAN-760: the multi-column form the training plan PATCHes use.
describe("stampIfAnyChanged", () => {
  it("stamps now() when any patched column is distinct from its new value", () => {
    const q = dialect.sqlToQuery(
      stampIfAnyChanged(
        [
          [trainingPlans.title, "Handstand"],
          [trainingPlans.startDate, null],
        ],
        trainingPlans.updatedAt,
      ),
    );
    expect(q.sql).toBe(
      'case when "training_plans"."title" is distinct from $1 or "training_plans"."start_date" is distinct from $2 then now() else "training_plans"."updated_at" end',
    );
    expect(q.params).toEqual(["Handstand", null]);
  });

  it("keeps the old stamp for an empty patch", () => {
    const q = dialect.sqlToQuery(stampIfAnyChanged([], trainingPlans.updatedAt));
    expect(q.sql).toBe('"training_plans"."updated_at"');
  });

  // SHAN-762: practice settings stamp updatedBy with the editor's id.
  it("writes the given stamp instead of now() when one is passed", () => {
    const q = dialect.sqlToQuery(
      stampIfAnyChanged(
        [[practiceSettings.setsPerStrike, 5]],
        practiceSettings.updatedBy,
        sql`${"u1"}::uuid`,
      ),
    );
    expect(q.sql).toBe(
      'case when "practice_settings"."sets_per_strike" is distinct from $1 then $2::uuid else "practice_settings"."updated_by" end',
    );
    expect(q.params).toEqual([5, "u1"]);
  });
});
