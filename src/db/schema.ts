import {
  pgTable,
  pgEnum,
  uuid,
  varchar,
  text,
  jsonb,
  timestamp,
  date,
  integer,
  serial,
  unique,
  uniqueIndex,
  index,
  foreignKey,
  customType,
  boolean,
  real,
  primaryKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// Custom pgvector column type
const vector = customType<{ data: number[]; driverData: string }>({
  dataType(config) {
    const dimensions = (config as { dimensions?: number })?.dimensions ?? 384;
    return `vector(${dimensions})`;
  },
  toDriver(value: number[]): string {
    return `[${value.join(",")}]`;
  },
  fromDriver(value: string): number[] {
    return value
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(Number);
  },
});

// ------------------------------------------------------------------
// users
// ------------------------------------------------------------------
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    googleId: varchar("google_id", { length: 255 }).notNull().unique(),
    email: varchar("email", { length: 255 }).notNull(),
    name: varchar("name", { length: 255 }),
    avatarUrl: text("avatar_url"),
    // IANA TZ identifier the user posts in. Drives "today" calculation and
    // the [tz] tag shown to viewers in a different TZ.
    timezone: varchar("timezone", { length: 64 }).notNull().default("America/Chicago"),
    // Optional 4-digit author-level PIN that unlocks every one of the user's
    // tea entries (SHAN-320). When set, the per-entry PIN gate also accepts
    // this value. Null = no universal PIN configured (default).
    universalTeaPin: varchar("universal_tea_pin", { length: 4 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("users_google_id_idx").on(t.googleId)]
);

// ------------------------------------------------------------------
// activities
// ------------------------------------------------------------------
export const activities = pgTable(
  "activities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    date: date("date").notNull(),
    source: varchar("source", { length: 50 }).notNull(),
    type: varchar("type", { length: 100 }).notNull(),
    data: jsonb("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("activities_date_source_type_data_unique").on(t.date, t.source, t.type, t.data),
    index("activities_date_idx").on(t.date),
  ]
);

// ------------------------------------------------------------------
// legacy_diary_entries (formerly diary_entries — AI-generated archive, frozen)
// ------------------------------------------------------------------
export const diaryEntries = pgTable(
  "legacy_diary_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    date: date("date").notNull().unique(),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: 384 } as never),
    voiceProfileVersion: integer("voice_profile_version"),
    generationMetadata: jsonb("generation_metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("legacy_diary_entries_embedding_hnsw_idx")
      .using("hnsw", t.embedding.op("vector_cosine_ops"))
  ]
);

// ------------------------------------------------------------------
// summaries
// ------------------------------------------------------------------
export const summaries = pgTable(
  "summaries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    level: varchar("level", { length: 20 }).notNull(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: 384 } as never),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("summaries_level_start_date_end_date_unique").on(t.level, t.startDate, t.endDate),
    index("summaries_embedding_hnsw_idx")
      .using("hnsw", t.embedding.op("vector_cosine_ops"))
  ]
);

// ------------------------------------------------------------------
// voice_profiles
// ------------------------------------------------------------------
export const voiceProfiles = pgTable("voice_profiles", {
  id: serial("id").primaryKey(),
  version: integer("version").notNull().unique(),
  profileText: text("profile_text").notNull(),
  derivedFrom: jsonb("derived_from"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ------------------------------------------------------------------
// corrections
// ------------------------------------------------------------------
export const corrections = pgTable(
  "corrections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => diaryEntries.id, { onDelete: "cascade" }),
    suggestionText: text("suggestion_text").notNull(),
    originalContent: text("original_content").notNull(),
    correctedContent: text("corrected_content"),
    extractedFacts: jsonb("extracted_facts"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("corrections_entry_id_idx").on(t.entryId)]
);

// ------------------------------------------------------------------
// learned_facts
// ------------------------------------------------------------------
export const learnedFacts = pgTable(
  "learned_facts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    factText: text("fact_text").notNull(),
    embedding: vector("embedding", { dimensions: 384 } as never),
    sourceCorrectionId: uuid("source_correction_id").references(
      () => corrections.id,
      { onDelete: "set null" }
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("learned_facts_embedding_hnsw_idx")
      .using("hnsw", t.embedding.op("vector_cosine_ops"))
  ]
);

// ------------------------------------------------------------------
// slot_assignments — maps periodic table atomic numbers to app IDs per user
// ------------------------------------------------------------------
export const slotAssignments = pgTable("slot_assignments", {
  id: serial("id").primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" })
    .unique(),
  assignments: jsonb("assignments").notNull().default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ------------------------------------------------------------------
// rng_plaid_tokens
// ------------------------------------------------------------------
export const rngPlaidTokens = pgTable("rng_plaid_tokens", {
  id: serial("id").primaryKey(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  accessToken: text("access_token").notNull(),
  itemId: text("item_id").notNull(),
  institutionName: text("institution_name"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
});

// ------------------------------------------------------------------
// rng_monthly_spend
// ------------------------------------------------------------------
// One cached total per (user, month). SHAN-584: this used to be keyed by month
// alone, so the first user's cached spend was served to every user. user_id is
// nullable only for the two pre-SHAN-584 rows, which belonged to a Plaid token
// whose user is gone; reads filter on user_id, so those rows are never served.
export const rngMonthlySpend = pgTable(
  "rng_monthly_spend",
  {
    id: serial("id").primaryKey(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    yearMonth: varchar("year_month", { length: 7 }).notNull(),
    totalSpend: text("total_spend").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [unique("rng_monthly_spend_user_year_month_unique").on(t.userId, t.yearMonth)]
);

// ------------------------------------------------------------------
// rng_decisions
// ------------------------------------------------------------------
export const rngDecisions = pgTable(
  "rng_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    url: text("url"),
    productName: text("product_name").notNull(),
    price: text("price").notNull(),
    genericCategory: text("generic_category").notNull(),
    isEntertainment: boolean("is_entertainment").notNull(),
    avatarUrl: text("avatar_url"),
    balanceAtTime: text("balance_at_time"),
    remainingBudget: text("remaining_budget"),
    threshold: integer("threshold"),
    roll: integer("roll"),
    result: varchar("result", { length: 20 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [
    // Composite (user_id, created_at) serves the only read query —
    // keyset-paginated GET /api/rng/history: WHERE user_id = ? [AND created_at <
    // cursor] ORDER BY created_at DESC. Mirrors loan_entries_user_created_idx /
    // tea_entries_author_created_idx. Replaces the old created_at-alone index,
    // which backed no query (all rng_decisions reads are user-scoped) and left
    // user_id unindexed.
    index("rng_decisions_user_created_idx").on(t.userId, t.createdAt),
  ]
);

// ------------------------------------------------------------------
// vocab_words
// ------------------------------------------------------------------
export const vocabWords = pgTable(
  "vocab_words",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    word: varchar("word", { length: 255 }).notNull(),
    language: varchar("language", { length: 50 }).notNull(),
    category: varchar("category", { length: 100 }).notNull().default("vocabulary"),
    definition: text("definition"),
    pronunciation: varchar("pronunciation", { length: 255 }),
    partOfSpeech: varchar("part_of_speech", { length: 50 }),
    exampleSentence: text("example_sentence"),
    labels: jsonb("labels").default([]),
    aiMetadata: jsonb("ai_metadata"),
    source: jsonb("source"),
    // Location-memorization technique (SHAN-339): distinct place-names where this
    // card has been practiced. Once practiced at LONG_TERM_THRESHOLD (7) different
    // locations the knowledge is considered long-term memorized. longTermMemorized
    // is a denormalized flag (recomputed on every write) kept as its own column so
    // it can be filtered on cheaply later.
    memorizationLocations: jsonb("memorization_locations").default([]),
    longTermMemorized: boolean("long_term_memorized").notNull().default(false),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    // SHAN-410: composite (filter, created_at) indexes so the knowledge browse
    // query (GET /entries) — WHERE language|category = ? ORDER BY created_at DESC —
    // filters and returns rows in sort order via one index scan, no separate Sort.
    // Leading-column prefix still covers equality-only lookups, so these replace
    // the old standalone (language)/(category) indexes rather than adding to them.
    // The category browse has since stopped using its index: categories match
    // in any casing, on lower(trim(category)) (modules/knowledge/category.ts),
    // which a plain column index can't serve. Fine at a few hundred cards; past
    // that, add an expression index on (lower(trim(category)), created_at).
    index("vocab_words_language_created_idx").on(t.language, t.createdAt),
    index("vocab_words_category_created_idx").on(t.category, t.createdAt),
    // Kept for the no-filter default browse (ORDER BY created_at with no WHERE).
    index("vocab_words_created_at_idx").on(t.createdAt),
    index("vocab_words_created_by_idx").on(t.createdBy),
  ]
);

// ------------------------------------------------------------------
// vocab_connections
// ------------------------------------------------------------------
export const vocabConnections = pgTable(
  "vocab_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fromWordId: uuid("from_word_id")
      .notNull()
      .references(() => vocabWords.id, { onDelete: "cascade" }),
    toWordId: uuid("to_word_id")
      .notNull()
      .references(() => vocabWords.id, { onDelete: "cascade" }),
    connectionType: varchar("connection_type", { length: 50 }).notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("vocab_connections_from_idx").on(t.fromWordId),
    index("vocab_connections_to_idx").on(t.toWordId),
    unique("vocab_connections_unique").on(
      t.fromWordId,
      t.toWordId,
      t.connectionType
    ),
  ]
);

// ------------------------------------------------------------------
// knowledge_comments — wiki-style comment thread per vocab_words entry
// ------------------------------------------------------------------
export const knowledgeComments = pgTable(
  "knowledge_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => vocabWords.id, { onDelete: "cascade" }),
    parentCommentId: uuid("parent_comment_id"),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    content: text("content").notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("knowledge_comments_entry_idx").on(t.entryId),
    // SHAN-574: deleting a parent promotes its replies to top level instead
    // of orphaning them under an id the thread UI can never draw.
    foreignKey({
      columns: [t.parentCommentId],
      foreignColumns: [t.id],
      name: "knowledge_comments_parent_comment_id_fk",
    }).onDelete("set null"),
  ]
);

// ------------------------------------------------------------------
// rng_ban_list
// ------------------------------------------------------------------
export const rngBanList = pgTable(
  "rng_ban_list",
  {
    id: serial("id").primaryKey(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    genericCategory: text("generic_category").notNull(),
    bannedAt: timestamp("banned_at", { withTimezone: true }).defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    sourceDecisionId: uuid("source_decision_id").references(() => rngDecisions.id),
  },
  (t) => [
    index("rng_ban_list_expires_at_idx").on(t.expiresAt),
    // Hot path: POST /api/rng/evaluate and GET /api/rng/bans filter
    // WHERE user_id = ? AND expires_at > now() on every request. The
    // expires_at-only index forces a global-active-ban scan then a
    // user_id heap filter; this composite serves the WHERE clause directly.
    index("rng_ban_list_user_expires_idx").on(t.userId, t.expiresAt),
  ]
);

// ───────────────────────────────────────────────────────────────────
// Journal pivot — collaborative blog tables
// ───────────────────────────────────────────────────────────────────

export const journalEntryStatusEnum = pgEnum("journal_entry_status", [
  "published",
  "trashed",
]);

export const versionSourceEnum = pgEnum("journal_version_source", [
  "direct",
  "suggestion",
  "revert",
]);

export const suggestionStatusEnum = pgEnum("journal_suggestion_status", [
  "pending",
  "approved",
  "rejected",
  "withdrawn",
]);

export const reactionEmojiEnum = pgEnum("reaction_emoji", [
  "+1",
  "-1",
  "laugh",
  "heart",
  "hooray",
  "rocket",
  "eyes",
  "confused",
]);

export const journalEntries = pgTable("journal_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  date: date("date").notNull().unique(),
  authorId: uuid("author_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  // Snapshot of the author's TZ at create-time. Used by viewers in a
  // different TZ to render a [tz] tag so the date isn't confusing.
  // Nullable: pre-migration rows have no snapshot — render with no tag.
  authorTimezone: varchar("author_timezone", { length: 64 }),
  currentVersionId: uuid("current_version_id"),
  status: journalEntryStatusEnum("status").notNull().default("published"),
  editCount: integer("edit_count").notNull().default(1),
  pendingSuggestionCount: integer("pending_suggestion_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const journalVersions = pgTable(
  "journal_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => journalEntries.id, { onDelete: "cascade" }),
    versionNum: integer("version_num").notNull(),
    content: text("content").notNull(),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    editorId: uuid("editor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    source: versionSourceEnum("source").notNull(),
    suggestionId: uuid("suggestion_id"),
    parentVersionId: uuid("parent_version_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("journal_versions_entry_id_version_num_unique").on(t.entryId, t.versionNum),
    index("journal_versions_entry_idx").on(t.entryId),
  ]
);

export const journalSuggestions = pgTable(
  "journal_suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => journalEntries.id, { onDelete: "cascade" }),
    proposerId: uuid("proposer_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    authorTimezone: varchar("author_timezone", { length: 64 }),
    baseVersionId: uuid("base_version_id")
      .notNull()
      .references(() => journalVersions.id),
    proposedContent: text("proposed_content").notNull(),
    status: suggestionStatusEnum("status").notNull().default("pending"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    rejectionReason: text("rejection_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("journal_suggestions_entry_status_idx").on(t.entryId, t.status),
    index("journal_suggestions_proposer_idx").on(t.proposerId),
  ]
);

export const journalComments = pgTable(
  "journal_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => journalEntries.id, { onDelete: "cascade" }),
    parentCommentId: uuid("parent_comment_id"),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    authorTimezone: varchar("author_timezone", { length: 64 }),
    content: text("content").notNull(),
    // SHAN-577: an inline note. Null for an ordinary comment; for a note it is
    // {target, quote, prefix, suffix}: which part of the page ("entry" or an
    // append id) and the rendered text the note is pinned to, with a little
    // context either side so a phrase that appears twice resolves to the right
    // one. Text, not offsets, so a note survives edits that leave its words
    // alone. Only ever set on a top-level comment; replies live in its thread.
    anchor: jsonb("anchor"),
    // SHAN-596: how the note came to be. Null for anything a person typed;
    // {kind: "ai", provider, model} for an Explain answer saved as a note,
    // which the reader paid for with their own key and which doubles as the
    // cache that stops the same selection being explained twice.
    meta: jsonb("meta"),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("journal_comments_entry_idx").on(t.entryId),
    // SHAN-574: deleting a parent promotes its replies to top level.
    foreignKey({
      columns: [t.parentCommentId],
      foreignColumns: [t.id],
      name: "journal_comments_parent_comment_id_fk",
    }).onDelete("set null"),
  ]
);

export const entryReactions = pgTable(
  "entry_reactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => journalEntries.id, { onDelete: "cascade" }),
    emoji: reactionEmojiEnum("emoji").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("entry_reactions_user_id_entry_id_emoji_unique").on(t.userId, t.entryId, t.emoji),
    // Reaction summaries filter by entry_id alone (summarizeEntryReactions).
    // The composite unique above leads with user_id, so it can't serve that
    // query — without this index it seq-scans the whole table.
    index("entry_reactions_entry_id_idx").on(t.entryId),
  ]
);

export const commentReactions = pgTable(
  "comment_reactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    commentId: uuid("comment_id")
      .notNull()
      .references(() => journalComments.id, { onDelete: "cascade" }),
    emoji: reactionEmojiEnum("emoji").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("comment_reactions_user_id_comment_id_emoji_unique").on(t.userId, t.commentId, t.emoji),
    // Filtered by comment_id alone (summarizeCommentReactions + comments-repo
    // batch inArray). The composite unique leads with user_id and can't serve
    // it, so this avoids a seq scan per comment-reaction lookup.
    index("comment_reactions_comment_id_idx").on(t.commentId),
  ]
);

export const journalAppends = pgTable(
  "journal_appends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => journalEntries.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    authorTimezone: varchar("author_timezone", { length: 64 }),
    content: text("content").notNull(),
    // SHAN-483: appends are editable and soft-deletable now. Soft rather than
    // hard delete so a mistaken removal is recoverable and the audit row in
    // journal_activity still points at a real target.
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("journal_appends_entry_created_idx").on(t.entryId, t.createdAt),
  ]
);

// ------------------------------------------------------------------
// journal_activity (SHAN-483) — append-only audit trail for every journal
// mutation. Exists because the journal had no way to answer "who changed
// this, and was it a person or one of their agents?": journal_versions only
// covers the entry BODY, and a PAT request resolves to its owner's user id,
// so agent writes were indistinguishable from the human's.
//
// actor_token_id is the fix — it is null for browser (JWT) sessions and set
// to the api_tokens row for PAT writes, so the feed can render "Shane via
// jira-worker". ON DELETE SET NULL so revoking and deleting a token never
// erases history, it just anonymizes the agent label.
//
// entry_date is denormalized on purpose: the feed is read far more often
// than it is written, and this keeps a site-wide listing from joining back
// to journal_entries just to render a link. It also means an activity row
// survives readably even though the entry FK cascades on delete.
// ------------------------------------------------------------------
export const journalActivityActionEnum = pgEnum("journal_activity_action", [
  "entry.create",
  "entry.delete",
  "entry.revert",
  "append.create",
  "append.update",
  "append.delete",
  "comment.create",
  "comment.update",
  "comment.delete",
  "suggestion.create",
  "suggestion.approve",
  "suggestion.reject",
  "suggestion.withdraw",
]);

export const journalActivity = pgTable(
  "journal_activity",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id").references(() => journalEntries.id, { onDelete: "set null" }),
    entryDate: date("entry_date").notNull(),
    action: journalActivityActionEnum("action").notNull(),
    // Free-form rather than an enum: the target is whichever row the action
    // touched ("entry" | "append" | "comment" | "suggestion"), and a new
    // journal object type should not need a migration to start logging.
    targetType: varchar("target_type", { length: 32 }).notNull(),
    targetId: uuid("target_id"),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    actorTokenId: uuid("actor_token_id").references(() => apiTokens.id, { onDelete: "set null" }),
    // Small action-specific extras (version numbers, content length, reason).
    // Never the content itself — the feed is metadata, not a second copy.
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("journal_activity_created_idx").on(t.createdAt),
    index("journal_activity_entry_created_idx").on(t.entryId, t.createdAt),
  ]
);

// ------------------------------------------------------------------
// trips — single-blob HTML pages for travel itineraries. Dumb on purpose:
// any Claude-generated HTML works unchanged. Only metadata we capture is
// an optional title (extracted from <title> on upload) and the source
// filename for reference. Slug is URL-safe and unique site-wide.
// ------------------------------------------------------------------
export const trips = pgTable(
  "trips",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: varchar("slug", { length: 80 }).notNull().unique(),
    // Nullable: trips are a free-for-all. Authed uploads (PAT or JWT)
    // attribute to the user; anon uploads have ownerId = null. Anyone
    // can edit/delete any trip via the API; if abuse becomes a problem,
    // re-add the auth gates in routes.ts.
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    title: text("title"),
    html: text("html").notNull(),
    sourceFilename: varchar("source_filename", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("trips_owner_created_idx").on(t.ownerId, t.createdAt)],
);

// ------------------------------------------------------------------
// trip_groups — collaborative trip-planning groups (SHAN-268, Phase 1
// of SHAN-266). Members post raw idea fragments to trip_ideas; later
// phases consolidate those into an AI-generated itinerary with PR-style
// review. Auth-gated: JWT only, no PATs this phase.
// ------------------------------------------------------------------
export const tripGroups = pgTable(
  "trip_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: varchar("slug", { length: 80 }).notNull().unique(),
    // restrict: don't orphan a group if its creator's user row is wiped;
    // membership is the source of truth, owner is also a member row.
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    // AI-consolidated itinerary (SHAN-272, Phase 3 of SHAN-266). Shape:
    // { summary, days: [{ day, title, location, activities: [{ time,
    // title, notes }] }] } — validated by the zod schema in
    // modules/trip-groups/consolidator.ts before write. Direct write,
    // no version history; PR-style edits land in Phase 4.
    itinerary: jsonb("itinerary"),
    itineraryGeneratedAt: timestamp("itinerary_generated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("trip_groups_owner_idx").on(t.ownerId)],
);

export const tripGroupMembers = pgTable(
  "trip_group_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => tripGroups.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // "owner" | "member". Owner can manage members + delete group in
    // future phases; for Phase 1 only the column exists for forward
    // compatibility.
    role: varchar("role", { length: 20 }).notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("trip_group_members_group_user_unique").on(t.groupId, t.userId),
    index("trip_group_members_user_idx").on(t.userId),
  ],
);

// PR-style itinerary suggestions (SHAN-273, Phase 4 of SHAN-266). A
// non-owner consolidation (or any future member edit) lands here instead
// of writing trip_groups.itinerary directly; the owner approves or
// rejects. `itinerary` is the full proposed document (same shape as
// trip_groups.itinerary); `changedDays` is an int[] of day numbers that
// differed from the group's itinerary at creation time, used for
// pending-vs-pending conflict detection.
export const tripItinerarySuggestions = pgTable(
  "trip_itinerary_suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => tripGroups.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    itinerary: jsonb("itinerary").notNull(),
    changedDays: jsonb("changed_days").notNull().default([]),
    // SHAN-563: changedDays covers days only, so approve needs to know
    // whether the suggestion also rewrote the summary.
    summaryChanged: boolean("summary_changed").notNull().default(false),
    note: text("note"),
    // "pending" | "approved" | "rejected"
    status: varchar("status", { length: 20 }).notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: uuid("resolved_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [index("trip_itinerary_suggestions_group_status_idx").on(t.groupId, t.status)],
);

export const tripIdeas = pgTable(
  "trip_ideas",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => tripGroups.id, { onDelete: "cascade" }),
    // restrict: ideas are first-class content; refuse a user-delete if
    // they've contributed, same posture as journal_appends.authorId.
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("trip_ideas_group_created_idx").on(t.groupId, t.createdAt)],
);

export const apiTokens = pgTable("api_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  name: varchar("name", { length: 80 }).notNull(),
  tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
  scopes: text("scopes").array().notNull().default([]),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Binary blob column for storing image bytes inline.
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// Margin notes (SHAN-283): quick member comments anchored to the whole
// group, a day, or a specific activity. Activities have no stable ids,
// so activity anchors store (day, activity title) — a note follows its
// content through time-slot swaps and falls back to the day when the
// activity is renamed or removed.
export const tripGroupNotes = pgTable(
  "trip_group_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => tripGroups.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    // "group" | "day" | "activity"
    anchorType: varchar("anchor_type", { length: 20 }).notNull(),
    anchorDay: integer("anchor_day"),
    anchorActivity: text("anchor_activity"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("trip_group_notes_group_idx").on(t.groupId)],
);

// Collaborative sections on the group page (SHAN-283). First kind is
// "todo" — shared checklists like "Remember to bring". Items live in
// jsonb: [{ id, text, done, addedBy }]; whole-array updates are fine at
// trip-group cardinality.
export const tripGroupSections = pgTable(
  "trip_group_sections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => tripGroups.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    kind: varchar("kind", { length: 20 }).notNull().default("todo"),
    items: jsonb("items").notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("trip_group_sections_group_idx").on(t.groupId)],
);

// Per-user Google Calendar connections (SHAN-278). Stores the OAuth
// refresh token obtained from the GIS auth-code popup (calendar.events
// scope, WordByWord client). One row per user; reconnecting replaces it.
export const userCalendarConnections = pgTable("user_calendar_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  refreshToken: text("refresh_token").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Photos attached to itinerary days (SHAN-275, Phase 5 of SHAN-266).
// Two row flavors discriminated by `source`: "user" rows carry the bytes
// (journal_images bytea pattern) and are served from
// /:slug/itinerary/photos/:id/raw; "unsplash" rows carry only the
// hotlink URL + attribution (Unsplash API terms require hotlinking and
// credit, not copying bytes).
export const tripGroupPhotos = pgTable(
  "trip_group_photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => tripGroups.id, { onDelete: "cascade" }),
    day: integer("day").notNull(),
    // null for unsplash auto-fills; set null on user wipe so the photo
    // survives its uploader.
    uploaderId: uuid("uploader_id").references(() => users.id, { onDelete: "set null" }),
    // "user" | "unsplash"
    source: varchar("source", { length: 20 }).notNull().default("user"),
    mimeType: varchar("mime_type", { length: 100 }),
    byteSize: integer("byte_size"),
    data: bytea("data"),
    externalUrl: text("external_url"),
    attribution: text("attribution"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("trip_group_photos_group_day_idx").on(t.groupId, t.day)],
);

// Inline image storage for the markdown editor. Bytes live in the row; routes
// stream them out at GET /api/journal/images/:id. Cap on insert (5MB), no
// separate object store — keeps the dep surface small.
export const journalImages = pgTable(
  "journal_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    mimeType: varchar("mime_type", { length: 100 }).notNull(),
    byteSize: integer("byte_size").notNull(),
    data: bytea("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("journal_images_uploaded_by_idx").on(t.uploadedBy)],
);

// ------------------------------------------------------------------
// tea_entries — private, per-post PIN-gated journal posts (SHAN-291).
// Separate from journal_entries on purpose: tea entries are NOT
// date-unique (a user can post many per day) and live outside the
// public timeline. Auth model: only the author can list their own tea
// entries; anyone with the entry id can attempt to view by submitting
// the correct 4-digit PIN via the X-Tea-Pin header.
//
// PIN is stored plaintext because the ticket requires the author to be
// able to view (and toggle-reveal) their own PIN — a hash can't be
// reversed. The DB row already holds the content the PIN is gating, so
// PIN plaintext doesn't widen the attack surface materially; a DB dump
// already exposes the secret content. Wire-level access is still gated
// by the PIN.
// ------------------------------------------------------------------
export const teaEntries = pgTable(
  "tea_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    authorTimezone: varchar("author_timezone", { length: 64 }),
    title: text("title"),
    content: text("content").notNull(),
    pin: varchar("pin", { length: 8 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("tea_entries_author_created_idx").on(t.authorId, t.createdAt)],
);

// ------------------------------------------------------------------
// loan_entries — "Who Owes Me" element
// Per-user ledger of money the signed-in user has lent out. Amount is text
// to preserve decimal precision (same pattern as rngDecisions.price).
// ------------------------------------------------------------------
export const loanEntries = pgTable(
  "loan_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    borrowerName: varchar("borrower_name", { length: 255 }).notNull(),
    amount: text("amount").notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    description: text("description"),
    status: varchar("status", { length: 20 }).notNull().default("outstanding"),
    // Which way the debt runs: "owed_to_me" (someone borrowed from Shane, the
    // default and legacy behavior) or "i_owe" (Shane owes someone else).
    direction: varchar("direction", { length: 20 }).notNull().default("owed_to_me"),
    repaidAt: timestamp("repaid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Composite (user_id, created_at) serves the only list query —
    // keyset-paginated GET /api/loans: WHERE user_id = ? [AND created_at <
    // cursor] ORDER BY created_at DESC. Mirrors trips_owner_created_idx /
    // tea_entries_author_created_idx. Replaces the old pair of single-column
    // indexes: user_id alone was subsumed by this prefix, and created_at alone
    // backed no query (all loan reads are user-scoped).
    index("loan_entries_user_created_idx").on(t.userId, t.createdAt),
  ],
);

// ------------------------------------------------------------------
// practice — per-item prescription, per-user history, sessions, timer
// state, admin-editable thresholds. See docs/superpowers/specs/
// 2026-05-24-practice-element-design.md.
// ------------------------------------------------------------------
export const practicePrescriptions = pgTable(
  "practice_prescriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    itemId: uuid("item_id")
      .notNull()
      .unique()
      .references(() => vocabWords.id, { onDelete: "cascade" }),
    setMode: varchar("set_mode", { length: 10 }).notNull(),
    setSize: integer("set_size").notNull(),
    restSeconds: integer("rest_seconds").notNull().default(30),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

export const practiceLocations = pgTable(
  "practice_locations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 120 }).notNull(),
    normalized: varchar("normalized", { length: 120 }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("practice_locations_user_normalized_unique").on(t.userId, t.normalized),
    index("practice_locations_user_recent_idx").on(t.userId, t.lastUsedAt),
  ],
);

export const practiceSessions = pgTable(
  "practice_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    categoryFilter: varchar("category_filter", { length: 100 }),
    nItemsRequested: integer("n_items_requested").notNull(),
    // Vocab practice mode (2026-07-24). 'workout' = the timed Fitbod runner (default,
    // existing behavior); 'vocab' = the Shanbay-style flashcard SRS. Vocab sessions
    // declare their location once up front (these three columns); workout sessions
    // leave them null and prompt per item.
    mode: varchar("mode", { length: 10 }).notNull().default("workout"),
    locationId: uuid("location_id").references(() => practiceLocations.id, { onDelete: "set null" }),
    locationName: varchar("location_name", { length: 120 }),
    locationNormalized: varchar("location_normalized", { length: 120 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("practice_sessions_user_started_idx").on(t.userId, t.startedAt)],
);

export const practiceSessionItems = pgTable(
  "practice_session_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => practiceSessions.id, { onDelete: "cascade" }),
    itemId: uuid("item_id")
      .notNull()
      .references(() => vocabWords.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    locationId: uuid("location_id").references(() => practiceLocations.id, { onDelete: "set null" }),
    locationName: varchar("location_name", { length: 120 }),
    setsCompleted: integer("sets_completed").notNull().default(0),
    timerState: jsonb("timer_state"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    index("practice_session_items_item_loc_idx").on(t.itemId, t.locationId),
    index("practice_session_items_session_pos_idx").on(t.sessionId, t.position),
  ],
);

export const practiceSettings = pgTable("practice_settings", {
  id: integer("id").primaryKey(),
  setsPerStrike: integer("sets_per_strike").notNull().default(5),
  strikesPerLoadedLocation: integer("strikes_per_loaded_location").notNull().default(5),
  locationsToSolidify: integer("locations_to_solidify").notNull().default(7),
  // Vocab SRS interval ladder (2026-07-24), admin-editable. Days added to due_at when
  // a word climbs to level 1 / level 2, and after a lapse (forget). vocabLevelToMemorize
  // is the level (default 3) that marks a word memorized at a location.
  vocabIntervalL1Days: integer("vocab_interval_l1_days").notNull().default(1),
  vocabIntervalL2Days: integer("vocab_interval_l2_days").notNull().default(3),
  vocabLapseIntervalDays: integer("vocab_lapse_interval_days").notNull().default(1),
  vocabLevelToMemorize: integer("vocab_level_to_memorize").notNull().default(3),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
});

// ------------------------------------------------------------------
// vocab_srs — Shanbay-style flashcard SRS state, one row per
// (user, word, location). See docs/superpowers/specs/
// 2026-07-24-vocab-practice-mode-design.md.
// ------------------------------------------------------------------
export const vocabSrs = pgTable(
  "vocab_srs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    itemId: uuid("item_id")
      .notNull()
      .references(() => vocabWords.id, { onDelete: "cascade" }),
    locationId: uuid("location_id").references(() => practiceLocations.id, { onDelete: "set null" }),
    locationName: varchar("location_name", { length: 120 }).notNull(),
    locationNormalized: varchar("location_normalized", { length: 120 }).notNull(),
    level: integer("level").notNull().default(0),
    dueAt: timestamp("due_at", { withTimezone: true }),
    memorizedAt: timestamp("memorized_at", { withTimezone: true }),
    lastReviewedAt: timestamp("last_reviewed_at", { withTimezone: true }),
    reps: integer("reps").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("vocab_srs_user_item_loc_unique").on(t.userId, t.itemId, t.locationNormalized),
    index("vocab_srs_due_idx").on(t.userId, t.locationNormalized, t.dueAt),
    index("vocab_srs_item_idx").on(t.userId, t.itemId),
  ],
);

// ------------------------------------------------------------------
// vocab_reviews — append-only grade log for vocab practice sessions.
// ------------------------------------------------------------------
export const vocabReviews = pgTable(
  "vocab_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => practiceSessions.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    itemId: uuid("item_id")
      .notNull()
      .references(() => vocabWords.id, { onDelete: "cascade" }),
    grade: varchar("grade", { length: 10 }).notNull(),
    levelBefore: integer("level_before").notNull(),
    levelAfter: integer("level_after").notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("vocab_reviews_session_idx").on(t.sessionId)],
);

// ------------------------------------------------------------------
// skincare_products — "Skincare" element (SHAN-364 Phase 1, SHAN-365)
// Per-user list of skincare products, split into a morning and a night
// routine (timeOfDay). Each product carries a free-arrange `position`
// within its routine (drag/arrow reorder, imitating the trips element)
// and a `startedAt` timestamp — the "consistency timer" start, so the
// frontend can render "Day N" since the routine was started. Image URL
// is nullable now (manual entry in Phase 2); auto-fetch lands in Phase 3.
// ------------------------------------------------------------------
export const skincareProducts = pgTable(
  "skincare_products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // "morning" | "night" — enforced by the zod schema in routes.ts.
    timeOfDay: varchar("time_of_day", { length: 10 }).notNull(),
    name: text("name").notNull(),
    brand: text("brand"),
    imageUrl: text("image_url"),
    position: integer("position").notNull(),
    // Streak/timer anchor: when the product (and thus the routine) started.
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("skincare_products_user_time_pos_idx").on(t.userId, t.timeOfDay, t.position),
  ],
);

// ------------------------------------------------------------------
// scoreboard_* - "Supermassive Scoreboard" element (SHAN-435)
// Public arcade-hall scoreboard for friendly IRL games. Games carry
// SVG path data fetched from game-icons.net (CC BY 3.0) at creation,
// stored as text so the frontend renders a plain <svg><path> with no
// third-party markup injection. Reads are public; writes are owner
// (Shane) only. Players are plain name records, not site accounts.
// ------------------------------------------------------------------
export const scoreboardGames = pgTable("scoreboard_games", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 120 }).notNull(),
  description: text("description"),
  rules: text("rules"),
  // The concatenated <path d> data of the chosen game-icons.net icon,
  // background path stripped. Rendered inline with fill=currentColor.
  iconPath: text("icon_path").notNull(),
  iconViewBox: varchar("icon_view_box", { length: 64 })
    .notNull()
    .default("0 0 512 512"),
  // e.g. "delapouite/8-ball" - attribution + re-fetch handle.
  iconSlug: varchar("icon_slug", { length: 160 }).notNull(),
  // Palette token ("amber", "sky", ...) validated by zod in routes.ts.
  color: varchar("color", { length: 32 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const scoreboardPlayers = pgTable("scoreboard_players", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 80 }).notNull(),
  color: varchar("color", { length: 32 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const scoreboardMatches = pgTable(
  "scoreboard_matches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    gameId: uuid("game_id")
      .notNull()
      .references(() => scoreboardGames.id, { onDelete: "cascade" }),
    location: varchar("location", { length: 160 }),
    // "live" | "final" - enforced by the zod schema in routes.ts.
    status: varchar("status", { length: 16 }).notNull().default("live"),
    winnerPlayerId: uuid("winner_player_id").references(() => scoreboardPlayers.id, {
      onDelete: "set null",
    }),
    playedAt: timestamp("played_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("scoreboard_matches_game_created_idx").on(t.gameId, t.createdAt)],
);

export const scoreboardMatchPlayers = pgTable(
  "scoreboard_match_players",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => scoreboardMatches.id, { onDelete: "cascade" }),
    playerId: uuid("player_id")
      .notNull()
      .references(() => scoreboardPlayers.id, { onDelete: "cascade" }),
    score: integer("score").notNull().default(0),
    position: integer("position").notNull(),
  },
  (t) => [unique("scoreboard_match_players_match_player_uq").on(t.matchId, t.playerId)],
);

// ------------------------------------------------------------------
// courses / course_covers / course_ratings / course_comments -
// "Courses" element (SHAN-437)
// Public catalog of Shane's interactive lecture courses (hosted on
// the supermassive-courses Railway service). Courses are registered
// by URL and auto-classified by Claude Haiku (category, difficulty,
// duration, tags, summary). Reads are public; course writes are
// owner (Shane) only; any signed-in user can rate (1-5 stars, one
// per user, upsert) and comment. Covers are uploaded images stored
// as bytea in a side table so list queries never select image
// bytes; when absent the frontend renders a generated cover.
// SHAN-617: a course can be private, for decks on sensitive material.
// A private course is invisible (404, left out of lists) to everyone
// but its creator and the site owner.
// ------------------------------------------------------------------
export const courses = pgTable(
  "courses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slug: varchar("slug", { length: 80 }).notNull().unique(),
    // The slide deck a course launches. Null for a course that is only
    // interactive lessons (course_content), which is played on shanejli.com.
    url: text("url").unique(),
    title: varchar("title", { length: 200 }).notNull(),
    description: text("description"),
    // zod-validated enum, see COURSE_CATEGORIES in modules/courses/repo.ts
    category: varchar("category", { length: 40 }).notNull().default("other"),
    // intro | intermediate | advanced (zod-validated)
    difficulty: varchar("difficulty", { length: 20 }).notNull().default("intermediate"),
    durationMinutes: integer("duration_minutes"),
    tags: jsonb("tags").notNull().default([]),
    // public | private (zod-validated, see COURSE_VISIBILITIES)
    visibility: varchar("visibility", { length: 10 }).notNull().default("public"),
    // SHAN-720: a certified course issues a certificate to every learner who
    // finishes all of its lessons. Only the site owner can set it for now.
    certified: boolean("certified").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("courses_created_idx").on(t.createdAt)],
);

// SHAN-720: one certificate per (learner, course), issued once every lesson of
// a certified course is finished. The name and title are copied in at issue
// time, so renaming the course or the account never rewrites a certificate
// someone has already shared. `code` is the public verification id.
export const courseCertificates = pgTable(
  "course_certificates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: varchar("code", { length: 16 }).notNull().unique(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    recipientName: varchar("recipient_name", { length: 120 }).notNull(),
    courseTitle: varchar("course_title", { length: 200 }).notNull(),
    // Mean of the server-graded best scores (each exam, the recall check), 0-100.
    score: integer("score").notNull(),
    lessonCount: integer("lesson_count").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("course_certificates_user_course_unique").on(t.userId, t.courseId)],
);

export const courseCovers = pgTable(
  "course_covers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    courseId: uuid("course_id")
      .notNull()
      .unique()
      .references(() => courses.id, { onDelete: "cascade" }),
    // Magic-byte sniffed server-side, never client-supplied.
    mimeType: varchar("mime_type", { length: 100 }).notNull(),
    byteSize: integer("byte_size").notNull(),
    data: bytea("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

// Interactive lessons for a course: one validated JSON document per course
// (see modules/courses/content-schema.ts), kept in a side table so catalog
// queries never read it. lesson_count/step_count are denormalised from the
// document on every write so the catalog can show them without parsing jsonb.
export const courseContent = pgTable("course_content", {
  courseId: uuid("course_id")
    .primaryKey()
    .references(() => courses.id, { onDelete: "cascade" }),
  content: jsonb("content").notNull(),
  lessonCount: integer("lesson_count").notNull(),
  stepCount: integer("step_count").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// One row per (learner, course, lesson), written when a lesson is finished.
// lesson_id is the id from the course's content document, not a FK: editing
// the document can drop a lesson, and its progress row is then simply unused.
export const courseProgress = pgTable(
  "course_progress",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    lessonId: varchar("lesson_id", { length: 64 }).notNull(),
    // 0-100, the share of graded steps answered right on the first try.
    bestScore: integer("best_score").notNull(),
    lastScore: integer("last_score").notNull(),
    attempts: integer("attempts").notNull().default(1),
    completedAt: timestamp("completed_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("course_progress_user_course_lesson_unique").on(t.userId, t.courseId, t.lessonId),
  ],
);

// SHAN-721: exam lessons are graded on the server and kept apart from
// course_progress, whose score the client reports. One row per learner per
// exam; passed_at is set by the first attempt that reaches the pass mark.
export const courseExamResults = pgTable(
  "course_exam_results",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    lessonId: varchar("lesson_id", { length: 64 }).notNull(),
    bestScore: integer("best_score").notNull(),
    lastScore: integer("last_score").notNull(),
    attempts: integer("attempts").notNull().default(1),
    passedAt: timestamp("passed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("course_exam_results_user_course_lesson_unique").on(t.userId, t.courseId, t.lessonId),
  ],
);

// SHAN-722: the spaced recall check on a certificate course, one row per
// learner per course. updated_at is the last sitting: a failed one restarts
// the day's wait before the next.
export const courseRecallResults = pgTable(
  "course_recall_results",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    bestScore: integer("best_score").notNull(),
    lastScore: integer("last_score").notNull(),
    attempts: integer("attempts").notNull().default(1),
    passedAt: timestamp("passed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("course_recall_results_user_course_unique").on(t.userId, t.courseId)],
);

// SHAN-723: a course is certified by review, not by a switch. The author
// submits it; a model reads the whole course and approves or rejects it with
// feedback. One row per submission, newest first; `content_hash` is the
// version of the lesson document that was reviewed, so an edit after approval
// is detected even when nothing else about the course changed.
export const courseReviews = pgTable(
  "course_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    // pending | approved | rejected | superseded (see review-repo.ts)
    status: varchar("status", { length: 12 }).notNull().default("pending"),
    summary: text("summary"),
    // string[]: what to change to be approved (empty on approval)
    feedback: jsonb("feedback").notNull().default([]),
    modelUsed: varchar("model_used", { length: 80 }),
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("course_reviews_course_idx").on(t.courseId, t.createdAt),
    index("course_reviews_status_idx").on(t.status),
  ],
);

export const courseRatings = pgTable(
  "course_ratings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    // 1-5, zod-validated in routes.ts
    stars: integer("stars").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("course_ratings_user_course_unique").on(t.userId, t.courseId),
    // The composite unique leads with user_id and cannot serve the
    // per-course aggregate query, so index course_id separately.
    index("course_ratings_course_idx").on(t.courseId),
  ],
);

export const courseComments = pgTable(
  "course_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    courseId: uuid("course_id")
      .notNull()
      .references(() => courses.id, { onDelete: "cascade" }),
    // Self-reference; the FK (SHAN-574) is in the table extras below.
    parentCommentId: uuid("parent_comment_id"),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    content: text("content").notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("course_comments_course_idx").on(t.courseId),
    // SHAN-574: deleting a parent promotes its replies to top level.
    foreignKey({
      columns: [t.parentCommentId],
      foreignColumns: [t.id],
      name: "course_comments_parent_comment_id_fk",
    }).onDelete("set null"),
  ],
);

// ---------------------------------------------------------------------------
// Blitz (SHAN-443): one SuperSync account per shanejli.com user. The SuperSync
// server lives in its own database (see modules/blitz/supersync-db.ts); this
// table only maps our user to its integer id there and holds the per-user
// encryption key, AES-256-GCM-wrapped with BLITZ_KEY_MASTER so a DB dump alone
// cannot decrypt anyone tasks.
// ---------------------------------------------------------------------------
export const blitzSyncAccounts = pgTable("blitz_sync_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "restrict" }),
  supersyncUserId: integer("supersync_user_id").notNull(),
  keyCiphertext: text("key_ciphertext").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Training plans (SHAN-468, Phase 1 of SHAN-467). A goal-driven skeleton for
// structured practice: a plan owns ordered days, a day owns ordered blocks
// ("Warm-up", "Foundation"), and a block owns ordered steps ("10 hip openers").
// Blocks carry the prescription the Phase 3 runner will time against; steps are
// the free-text instructions an agent fills in. Deliberately separate from
// practice_sessions — those are the ad-hoc Fitbod-style runs over knowledge
// items; a plan is an authored curriculum that repeats on a schedule.
// ---------------------------------------------------------------------------
export const trainingPlans = pgTable(
  "training_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Readable handle so an agent can address a plan it just authored without
    // round-tripping the uuid. Unique per user, not globally.
    slug: varchar("slug", { length: 120 }).notNull(),
    title: varchar("title", { length: 160 }).notNull(),
    goal: text("goal"),
    description: text("description"),
    discipline: varchar("discipline", { length: 60 }),
    status: varchar("status", { length: 12 }).notNull().default("draft"),
    visibility: varchar("visibility", { length: 10 }).notNull().default("private"),
    startDate: date("start_date"),
    daysPerWeek: integer("days_per_week"),
    // Phase 4 (SHAN-473). Local clock time a session starts, "HH:MM"; null
    // makes the calendar feed emit all-day events instead of timed ones.
    sessionTime: varchar("session_time", { length: 5 }),
    // Minutes before the session the calendar should alert. Null = no VALARM.
    // Reminders ride the ICS feed rather than a notification service we do not
    // have, so the user's own calendar app does the nagging.
    reminderMinutes: integer("reminder_minutes"),
    // Bearer token for the unauthenticated .ics feed, minted on demand and
    // revocable. Null until the owner subscribes; never exposed to non-owners.
    icsToken: uuid("ics_token"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("training_plans_user_slug_unique").on(t.userId, t.slug),
    unique("training_plans_ics_token_unique").on(t.icsToken),
    index("training_plans_user_updated_idx").on(t.userId, t.updatedAt),
  ],
);

export const trainingPlanDays = pgTable(
  "training_plan_days",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    planId: uuid("plan_id")
      .notNull()
      .references(() => trainingPlans.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    label: varchar("label", { length: 120 }).notNull(),
    // 0=Sunday..6=Saturday, null when the day is just "the next session" rather
    // than pinned to a weekday. Phase 4's calendar reads this.
    weekday: integer("weekday"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("training_plan_days_plan_pos_idx").on(t.planId, t.position)],
);

export const trainingPlanBlocks = pgTable(
  "training_plan_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    dayId: uuid("day_id")
      .notNull()
      .references(() => trainingPlanDays.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    title: varchar("title", { length: 160 }).notNull(),
    kind: varchar("kind", { length: 20 }).notNull().default("other"),
    // 'time' blocks run a countdown of targetSeconds; 'reps' blocks count to
    // targetReps. Mirrors practice_prescriptions.setMode so the Phase 3 runner
    // can reuse the same timer component.
    mode: varchar("mode", { length: 10 }).notNull().default("time"),
    targetSeconds: integer("target_seconds"),
    targetReps: integer("target_reps"),
    sets: integer("sets").notNull().default(1),
    restSeconds: integer("rest_seconds").notNull().default(0),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("training_plan_blocks_day_pos_idx").on(t.dayId, t.position)],
);

export const trainingPlanSteps = pgTable(
  "training_plan_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    blockId: uuid("block_id")
      .notNull()
      .references(() => trainingPlanBlocks.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    text: varchar("text", { length: 300 }).notNull(),
    reps: integer("reps"),
    durationSeconds: integer("duration_seconds"),
  },
  (t) => [index("training_plan_steps_block_pos_idx").on(t.blockId, t.position)],
);

// One row per (user, block, calendar date) — the tally. Unique on that triple so
// a runner that re-syncs mid-set updates rather than duplicating.
export const trainingPlanCompletions = pgTable(
  "training_plan_completions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    planId: uuid("plan_id")
      .notNull()
      .references(() => trainingPlans.id, { onDelete: "cascade" }),
    blockId: uuid("block_id")
      .notNull()
      .references(() => trainingPlanBlocks.id, { onDelete: "cascade" }),
    isoDate: date("iso_date").notNull(),
    setsCompleted: integer("sets_completed").notNull().default(0),
    elapsedSeconds: integer("elapsed_seconds").notNull().default(0),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("training_plan_completions_user_block_date_unique").on(t.userId, t.blockId, t.isoDate),
    index("training_plan_completions_plan_date_idx").on(t.planId, t.isoDate),
  ],
);

// ------------------------------------------------------------------
// journal access (SHAN-474, Phase 1 of SHAN-472)
// ------------------------------------------------------------------
// Membership list for the invite-only journal. A row here means the user may
// read (and, subject to the existing author/scope rules, write) journal
// content. `role` is "owner" | "member"; exactly one owner is expected, and
// the JOURNAL_OWNER_EMAIL user self-heals into this table on first access
// check so the list can never lock everyone out.
export const journalAccess = pgTable(
  "journal_access",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: varchar("role", { length: 20 }).notNull().default("member"),
    // Who granted it. Null for the bootstrapped owner (nobody granted it) and
    // for invites created before the granter's user row existed.
    grantedBy: uuid("granted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("journal_access_user_unique").on(t.userId)],
);

// Google-Docs-style "request access". A signed-in user with no membership
// POSTs one of these; the owner approves (which writes a journal_access row)
// or rejects. Only one row per user is ever created — a re-request on a
// rejected row flips it back to pending rather than piling up duplicates.
export const journalAccessRequests = pgTable(
  "journal_access_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Optional note from the requester, same spirit as the Google Docs
    // "message to owner" field.
    message: text("message"),
    // "pending" | "approved" | "rejected"
    status: varchar("status", { length: 20 }).notNull().default("pending"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("journal_access_requests_user_unique").on(t.userId),
    index("journal_access_requests_status_idx").on(t.status),
  ],
);

// ───────────────────────────────────────────────────────────────────
// Blog (SHAN-478 Phase 1) — the public counterpart to the journal.
//
// Same mechanics as journal_entries/journal_versions (first-poster
// authorship, append-only revision history, revert), with two deliberate
// divergences:
//
//   1. Keyed by slug, not date. The journal is a diary: one entry per day,
//      `date` unique. A blog publishes many posts a day and wants readable
//      URLs, so the natural key is a generated slug + a separate title.
//   2. No membership gate. Every read path here is anonymous-public; the
//      journal's requireJournalMembership (SHAN-475) deliberately does not
//      appear in this module. Writes stay author-only.
// ───────────────────────────────────────────────────────────────────

export const blogPostStatusEnum = pgEnum("blog_post_status", [
  "published",
  "draft",
  "trashed",
]);

// No "suggestion" member (unlike journal_version_source): PR-style
// suggestions are Phase 4 work and adding an unused enum value now would
// make the eventual migration look like a rename.
export const blogVersionSourceEnum = pgEnum("blog_version_source", [
  "direct",
  "revert",
]);

export const blogPosts = pgTable(
  "blog_posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: varchar("slug", { length: 80 }).notNull().unique(),
    // Denormalized from the current version so the list query can sort and
    // filter on it without joining blog_versions.
    title: varchar("title", { length: 200 }).notNull(),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    // Author's IANA TZ at create time, same snapshot rationale as
    // journal_entries.author_timezone.
    authorTimezone: varchar("author_timezone", { length: 64 }),
    currentVersionId: uuid("current_version_id"),
    status: blogPostStatusEnum("status").notNull().default("published"),
    // SHAN-487. Cover art for the masonry tile and the detail hero. Metadata,
    // not content: swapping a cover is not a revision of the post, so it never
    // mints a blog_versions row and a revert leaves it alone. Normally a
    // relative /api/journal/images/<id> path (the shared uploader's output),
    // stored relative so it keeps working if the backend origin ever moves.
    coverImageUrl: varchar("cover_image_url", { length: 500 }),
    tags: jsonb("tags").notNull().default([]),
    editCount: integer("edit_count").notNull().default(1),
    // SHAN-488. Denormalized so the index can put a count on every tile
    // without a correlated subquery per row. Maintained in the same
    // transaction as the insert/delete in blog/comments-repo.ts; the
    // decrement is floored at 0 so a racing double-delete can't go negative.
    commentCount: integer("comment_count").notNull().default(0),
    // SHAN-541. Words in the current body, markdown control tokens excluded
    // (see modules/shared/word-count.ts). Denormalized for the same reason as
    // comment_count: the index tile needs a reading time, and the list query
    // deliberately ships only a 500-char excerpt, which is about 80 words and
    // therefore pinned every post at "1 min read". Written in the same
    // transaction as `title` and `current_version_id`, in the only two places
    // a body is ever written (blog/posts-repo.createPost and
    // blog/versions-repo.appendDirectVersion, which reverts route through).
    // 0 means "not counted yet" and renders as no reading time at all, which
    // is honest where a floored estimate was not.
    wordCount: integer("word_count").notNull().default(0),
    // Ordering key and keyset cursor for the public list. Separate from
    // created_at so a draft promoted to published later sorts by when it
    // went public, not when it was first typed.
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Serves the public list: WHERE status = 'published' ORDER BY published_at DESC.
    index("blog_posts_status_published_idx").on(t.status, t.publishedAt),
    index("blog_posts_author_idx").on(t.authorId),
  ],
);

export const blogVersions = pgTable(
  "blog_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    versionNum: integer("version_num").notNull(),
    // Titles are versioned too. The journal never needed this (its entries
    // are titled by date), but renaming a post is an edit like any other and
    // a revert has to restore the old title along with the old body.
    title: varchar("title", { length: 200 }).notNull(),
    content: text("content").notNull(),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    editorId: uuid("editor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    source: blogVersionSourceEnum("source").notNull(),
    parentVersionId: uuid("parent_version_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("blog_versions_post_id_version_num_unique").on(t.postId, t.versionNum),
    index("blog_versions_post_idx").on(t.postId),
  ],
);

// SHAN-488 Phase 4. The social layer on the public blog.
//
// Structurally journal_comments / entry_reactions with the membership gate
// gone: reads are anonymous, writes need any signed-in user, edit and delete
// are author-only. Two deliberate divergences from the journal shape:
//
//   - No parent_comment_id. The journal threads one level deep; a public
//     post's thread is mostly the author answering readers, which reads
//     better flat, and flat sidesteps the one genuinely awkward case in the
//     journal's version (comments are hard-deleted, so a threaded blog would
//     have to decide what happens to a reply whose parent is gone).
//   - No blog comment reactions. The journal has comment_reactions because a
//     journal thread is a two-person conversation where a thumbs-up is a
//     reply. On a public post the reaction that carries signal is the one on
//     the post itself.
export const blogComments = pgTable(
  "blog_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    authorTimezone: varchar("author_timezone", { length: 64 }),
    content: text("content").notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The only read path: every comment on one post, oldest first.
    index("blog_comments_post_created_idx").on(t.postId, t.createdAt),
  ],
);

export const blogPostReactions = pgTable(
  "blog_post_reactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    emoji: reactionEmojiEnum("emoji").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("blog_post_reactions_user_id_post_id_emoji_unique").on(t.userId, t.postId, t.emoji),
    // The summary query filters on post_id alone. The composite unique above
    // leads with user_id and can't serve it — same reason entry_reactions
    // carries its own entry_id index.
    index("blog_post_reactions_post_id_idx").on(t.postId),
  ],
);

// ------------------------------------------------------------------
// SHAN-596: bring-your-own-key AI (Explain) and private reader notes
// ------------------------------------------------------------------

// One key per provider per user. The key itself is AES-256-GCM sealed
// (modules/ai/crypto.ts) and never leaves the server again; `keyHint` is the
// last four characters, all the settings page ever shows.
export const userAiKeys = pgTable(
  "user_ai_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // "gemini" | "openai" | "anthropic" | "xai", detected from the key's format.
    provider: varchar("provider", { length: 20 }).notNull(),
    keySealed: text("key_sealed").notNull(),
    keyHint: varchar("key_hint", { length: 8 }).notNull(),
    // Text models the key could list when it was last checked, cheapest first.
    models: jsonb("models").notNull().default([]),
    // The cheapest model that actually answered the validation call.
    defaultModel: varchar("default_model", { length: 120 }).notNull(),
    // Chosen in Settings; null means "the cheapest that works" (defaultModel).
    preferredModel: varchar("preferred_model", { length: 120 }),
    // "ok" | "failing": flipped when an Explain call is refused for the key.
    status: varchar("status", { length: 12 }).notNull().default("ok"),
    lastError: text("last_error"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("user_ai_keys_user_provider_unique").on(t.userId, t.provider)],
);

export const userAiSettings = pgTable("user_ai_settings", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  // Null: use whichever key works, in the order the keys were added.
  preferredProvider: varchar("preferred_provider", { length: 20 }),
  // Whether new notes and explanations are also handed to the Knowledge
  // classifier to become cards. On unless the reader turns it off.
  notesToKnowledge: boolean("notes_to_knowledge").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Every model call made with a reader's key, for the usage dashboard. Cost is
// an estimate in millionths of a dollar from modules/ai/catalog.ts; null when
// the model's price is unknown.
export const aiUsageEvents = pgTable(
  "ai_usage_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: varchar("provider", { length: 20 }).notNull(),
    model: varchar("model", { length: 120 }).notNull(),
    // "explain" | "validate"
    feature: varchar("feature", { length: 20 }).notNull(),
    // "journal" | "blog" | "knowledge" for explain; null for key checks.
    surface: varchar("surface", { length: 20 }),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costMicroUsd: integer("cost_micro_usd"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_usage_events_user_created_idx").on(t.userId, t.createdAt)],
);

// Notes a reader pins to text on public pages (a blog post, a knowledge card).
// Private to the reader who wrote them, unlike journal notes, which live in
// journal_comments and are shared with every journal member.
export const readerNotes = pgTable(
  "reader_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // "blog" | "knowledge"
    surface: varchar("surface", { length: 20 }).notNull(),
    // The blog post id or the knowledge card id.
    resourceId: uuid("resource_id").notNull(),
    parentId: uuid("parent_id"),
    // {target, quote, prefix, suffix}, as on journal notes. Roots only.
    anchor: jsonb("anchor"),
    meta: jsonb("meta"),
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // SHAN-775: set when an edit changed the content; null on a never-edited note.
    editedAt: timestamp("edited_at", { withTimezone: true }),
  },
  (t) => [
    index("reader_notes_user_resource_idx").on(t.userId, t.surface, t.resourceId),
    foreignKey({
      columns: [t.parentId],
      foreignColumns: [t.id],
      name: "reader_notes_parent_id_fk",
    }).onDelete("cascade"),
  ],
);

// SHAN-597: where each reader left off in each journal entry, synced across
// their devices. One row per (reader, entry), overwritten on every save, so
// scrolling back up moves it back: this is the last place read, not the
// furthest.
export const journalReadingPositions = pgTable(
  "journal_reading_positions",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => journalEntries.id, { onDelete: "cascade" }),
    // 0..1 through the entry and its appends; 1 once the end is on screen.
    progress: real("progress").notNull().default(0),
    // {block, offset, text}: which text block sat on the reading line, how far
    // into it, and its opening words, so the spot survives another screen
    // width. `progress` is the fallback when an edit moved the block.
    anchor: jsonb("anchor").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "journal_reading_positions_pk", columns: [t.userId, t.entryId] }),
    index("journal_reading_positions_user_updated_idx").on(t.userId, t.updatedAt),
  ],
);

// SHAN-705: the same thing for blog posts. Same shape as the journal's so the
// one client tracker serves both; keyed on the post id, not the slug, so a
// position follows the post (slugs are stable, but ids are what we join on).
export const blogReadingPositions = pgTable(
  "blog_reading_positions",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    postId: uuid("post_id")
      .notNull()
      .references(() => blogPosts.id, { onDelete: "cascade" }),
    progress: real("progress").notNull().default(0),
    anchor: jsonb("anchor").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "blog_reading_positions_pk", columns: [t.userId, t.postId] }),
    index("blog_reading_positions_user_updated_idx").on(t.userId, t.updatedAt),
  ],
);

// ------------------------------------------------------------------
// humor_entries — "Humor" element: Shane's private joke bank.
// One row per clip that made him laugh (YouTube, Instagram, Bilibili,
// TikTok, X). He pastes the link; a local agent pipeline downloads and
// watches the clip and writes summary/tags/analysis back through the API
// with a PAT. Research agents add trending memes as source 'research'.
// Permanent until deleted. `url` is stored in its canonical clip form
// (one https spelling per clip, see modules/humor/url.ts) so the
// (user_id, url) unique constraint is the dedupe. platform/source/status
// are enforced by the zod schemas in modules/humor/routes.ts.
// ------------------------------------------------------------------
export const humorEntries = pgTable(
  "humor_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    // 'youtube' | 'instagram' | 'bilibili' | 'tiktok' | 'x' | 'other', derived
    // from the host on create.
    platform: text("platform").notNull(),
    // 'bank' (Shane's own pick) | 'research' (a trending meme an agent found).
    source: text("source").notNull().default("bank"),
    title: text("title"),
    note: text("note"),
    // 'pending' | 'watched' | 'failed' — the watcher pipeline's progress.
    status: text("status").notNull().default("pending"),
    summary: text("summary"),
    tags: text("tags").array().notNull().default([]),
    analysis: jsonb("analysis"),
    // 'YYYY-MM' the meme was trending, for research entries.
    trendMonth: text("trend_month"),
    watchedAt: timestamp("watched_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("humor_entries_user_url_unique").on(t.userId, t.url),
    index("humor_entries_user_created_idx").on(t.userId, t.createdAt.desc()),
  ],
);

// ------------------------------------------------------------------
// humor_playlists — playlists / saved collections (an Instagram saved
// collection, a YouTube playlist, a TikTok collection, a Bilibili favlist)
// Shane registers once instead of adding their clips one by one. A local
// agent visits each one, collects every clip and adds the new ones to
// humor_entries through POST /api/humor, then writes its sync report back
// here. The site never fetches a playlist itself. `url` is stored through
// normalizePlaylistUrl (an entry's normalizeHumorUrl, then no trailing "/"
// on the path), so (user_id, url) is the dedupe.
// Deleting a playlist never deletes the entries it brought in.
// ------------------------------------------------------------------
export const humorPlaylists = pgTable(
  "humor_playlists",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    // Same values as humor_entries.platform, derived from the stored url.
    platform: text("platform").notNull(),
    title: text("title"),
    note: text("note"),
    // The agent's last sync: when, 'ok' | 'failed', the error text on a
    // failure, and how many clips the playlist held.
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastSyncStatus: text("last_sync_status"),
    lastSyncError: text("last_sync_error"),
    itemCount: integer("item_count"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("humor_playlists_user_url_unique").on(t.userId, t.url),
    index("humor_playlists_user_created_idx").on(t.userId, t.createdAt.desc()),
  ],
);

// ------------------------------------------------------------------
// wheel_templates — "Spin Wheel" element: saved wheels of options
// (e.g. "Weekly dinner", the dishes proposed for the week) that can be
// loaded and spun again. The spin itself happens in the browser; only the
// wheel is stored. Names are unique per user ignoring case, so saving
// "Weekly dinner" twice is a 409 that names the existing template.
// ------------------------------------------------------------------
export const wheelTemplates = pgTable(
  "wheel_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // The wheel's slices in order; repeats are allowed (a repeat is a
    // heavier slice). Bounds are enforced in modules/wheels/routes.ts.
    entries: text("entries").array().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("wheel_templates_user_name_lower_idx").on(t.userId, sql`lower(${t.name})`),
    index("wheel_templates_user_updated_idx").on(t.userId, t.updatedAt.desc()),
  ],
);

// ------------------------------------------------------------------
// OAuth for MCP connectors. Claude's custom connectors (and any
// MCP client) sign in through the MCP authorization flow instead of a pasted
// PAT: the client registers itself (oauth_clients, RFC 7591), the owner signs
// in with Google on shanejli.com/oauth/authorize and approves, the client
// trades a one-time code (oauth_auth_codes, PKCE S256) for an access token.
// The access token is an ordinary api_tokens row, so scopes, rate limits and
// revocation on /settings/tokens all work as for a hand-minted PAT.
// ------------------------------------------------------------------
export const oauthClients = pgTable("oauth_clients", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientName: varchar("client_name", { length: 100 }),
  redirectUris: text("redirect_uris").array().notNull(),
  // sha256 of the client secret for clients that asked for client_secret_basic
  // or client_secret_post; null for public clients ("none").
  secretHash: varchar("secret_hash", { length: 64 }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const oauthAuthCodes = pgTable(
  "oauth_auth_codes",
  {
    // sha256 of the code; the code itself is only ever in the redirect.
    codeHash: varchar("code_hash", { length: 64 }).primaryKey(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: varchar("code_challenge", { length: 128 }).notNull(),
    scopes: text("scopes").array().notNull(),
    resource: text("resource"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("oauth_auth_codes_expires_idx").on(t.expiresAt)],
);

// What accounts other than the owner's spent on paid services, one shared row
// per service per UTC day. See modules/shared/paid-budget.ts.
export const paidUsage = pgTable(
  "paid_usage",
  {
    day: date("day").notNull(),
    service: varchar("service", { length: 20 }).notNull(),
    calls: integer("calls").notNull().default(0),
    tokens: integer("tokens").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.service] })],
);

// The one document of the owner's private page (modules/jays-room). The check
// on the key is what keeps it to a single row: a write replaces it.
export const ownerPage = pgTable(
  "owner_page",
  {
    id: integer("id").primaryKey().default(1),
    html: text("html").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("owner_page_one_row", sql`${t.id} = 1`)],
);
