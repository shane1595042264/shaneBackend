// How much of the database belongs to accounts other than the site owner's.
//
// Measured from the tables themselves, so deleting something gives the space
// back. WHOSE says whose each row is; a table with no line there or in
// NOT_BY_ACCOUNT fails a test, so a new table cannot be forgotten.
import { getTableColumns, getTableName, isTable, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import * as schema from "@/db/schema";
import { ownerEmail } from "@/modules/journal/access-repo";

/** SQL for the account a row `t` belongs to. */
export const WHOSE: Record<string, string> = {
  users: "t.id",
  slot_assignments: "t.user_id",
  rng_plaid_tokens: "t.user_id",
  rng_monthly_spend: "t.user_id",
  rng_decisions: "t.user_id",
  rng_ban_list: "t.user_id",
  vocab_words: "t.created_by",
  knowledge_comments: "t.author_id",
  journal_entries: "t.author_id",
  journal_versions: "t.editor_id",
  journal_suggestions: "t.proposer_id",
  journal_comments: "t.author_id",
  entry_reactions: "t.user_id",
  comment_reactions: "t.user_id",
  journal_appends: "t.author_id",
  journal_activity: "t.actor_id",
  journal_images: "t.uploaded_by",
  journal_access: "t.user_id",
  journal_access_requests: "t.user_id",
  journal_reading_positions: "t.user_id",
  trips: "t.owner_id",
  trip_groups: "t.owner_id",
  trip_group_members: "t.user_id",
  trip_itinerary_suggestions: "t.author_id",
  trip_ideas: "t.author_id",
  trip_group_notes: "t.author_id",
  // Any member may add to a section, whoever made it, and its items carry a
  // name rather than an account. So one the owner made in a group with other
  // members counts in full, against everyone's total but no single account.
  trip_group_sections: `CASE WHEN EXISTS (
      SELECT 1 FROM trip_group_members m WHERE m.group_id = t.group_id AND m.user_id <> t.created_by
    ) AND t.created_by IN (SELECT id FROM owner)
    THEN '00000000-0000-0000-0000-000000000000'::uuid ELSE t.created_by END`,
  trip_group_photos: "t.uploader_id",
  api_tokens: "t.user_id",
  user_calendar_connections: "t.user_id",
  tea_entries: "t.author_id",
  loan_entries: "t.user_id",
  practice_prescriptions: "t.created_by",
  practice_locations: "t.user_id",
  practice_sessions: "t.user_id",
  practice_session_items: "(SELECT s.user_id FROM practice_sessions s WHERE s.id = t.session_id)",
  practice_settings: "t.updated_by",
  vocab_srs: "t.user_id",
  vocab_reviews: "t.user_id",
  skincare_products: "t.user_id",
  scoreboard_games: "t.user_id",
  scoreboard_players: "t.user_id",
  scoreboard_matches: "t.user_id",
  scoreboard_match_players: "(SELECT m.user_id FROM scoreboard_matches m WHERE m.id = t.match_id)",
  courses: "t.user_id",
  course_certificates: "t.user_id",
  course_covers: "(SELECT c.user_id FROM courses c WHERE c.id = t.course_id)",
  course_content: "(SELECT c.user_id FROM courses c WHERE c.id = t.course_id)",
  course_progress: "t.user_id",
  course_exam_results: "t.user_id",
  course_recall_results: "t.user_id",
  course_reviews: "t.submitted_by",
  course_ratings: "t.user_id",
  course_comments: "t.author_id",
  blitz_sync_accounts: "t.user_id",
  training_plans: "t.user_id",
  training_plan_days: "(SELECT p.user_id FROM training_plans p WHERE p.id = t.plan_id)",
  training_plan_blocks:
    "(SELECT p.user_id FROM training_plan_days d JOIN training_plans p ON p.id = d.plan_id WHERE d.id = t.day_id)",
  training_plan_steps: `(SELECT p.user_id FROM training_plan_blocks b JOIN training_plan_days d ON d.id = b.day_id
      JOIN training_plans p ON p.id = d.plan_id WHERE b.id = t.block_id)`,
  training_plan_completions: "t.user_id",
  blog_posts: "t.author_id",
  blog_versions: "t.editor_id",
  blog_comments: "t.author_id",
  blog_post_reactions: "t.user_id",
  blog_reading_positions: "t.user_id",
  user_ai_keys: "t.user_id",
  user_ai_settings: "t.user_id",
  ai_usage_events: "t.user_id",
  reader_notes: "t.user_id",
  humor_entries: "t.user_id",
  humor_playlists: "t.user_id",
  wheel_templates: "t.user_id",
  oauth_auth_codes: "t.user_id",
};

/** Tables no account's request fills, and why. */
export const NOT_BY_ACCOUNT: Record<string, string> = {
  activities: "the owner's own feeds, by cron and a machine token",
  legacy_diary_entries: "nothing writes it any more",
  summaries: "nothing writes it any more",
  voice_profiles: "nothing writes it any more",
  corrections: "nothing writes it any more",
  learned_facts: "nothing writes it any more",
  vocab_connections: "only the owner links cards",
  oauth_clients: "no account yet; capped on its own in oauth/repo.ts",
  paid_usage: "four rows a day, by the server",
  owner_page: "one row, and only the owner writes it",
};

/** What a row costs beyond its values: header, indexes, page slack. */
const ROW_OVERHEAD = 1024;

let statement: SQL | null = null;
function measurement(): SQL {
  const parts = Object.values(schema)
    .filter((t) => isTable(t))
    .filter((t) => WHOSE[getTableName(t)])
    .map((t) => {
      // pg_column_size reads the stored size without loading the value, so a
      // table of 5 MB images is as cheap to measure as any other.
      const sizes = Object.values(getTableColumns(t)).map((c) => `coalesce(pg_column_size(t."${c.name}"), 0)`);
      const name = getTableName(t);
      return `SELECT ${WHOSE[name]} AS account, ${ROW_OVERHEAD} + ${sizes.join(" + ")} AS bytes FROM "${name}" t`;
    });
  return sql`
    WITH owner AS (SELECT id FROM users WHERE lower(trim(email)) = ${ownerEmail()}),
    stored AS (${sql.raw(parts.join("\nUNION ALL\n"))})
    SELECT account, sum(bytes)::float8 AS bytes FROM stored
    WHERE account IS NOT NULL AND account NOT IN (SELECT id FROM owner)
    GROUP BY account`;
}

/** Bytes each account but the owner's holds. Rows with no account are old ones of the owner's, and are left out. */
export async function storedByOthers(): Promise<{ total: number; byAccount: Map<string, number> }> {
  statement ??= measurement();
  const { rows } = await db.execute(statement);
  const byAccount = new Map((rows as { account: string; bytes: number }[]).map((r) => [r.account, Number(r.bytes)]));
  return { total: [...byAccount.values()].reduce((a, b) => a + b, 0), byAccount };
}
