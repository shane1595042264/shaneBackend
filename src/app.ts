import "@/modules/shared/zod-bounds";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { zValidator } from "@/modules/shared/zod-validator";
import { z } from "zod";
import { journalRoutes } from "@/modules/journal/routes";
import { journalReadingRoutes } from "@/modules/journal/reading-routes";
import { rngRoutes } from "@/modules/rng-capitalist/routes";
import { authRoutes } from "@/modules/auth/routes";
import { userPrefsRoutes } from "@/modules/auth/user-prefs-routes";
import { vocabularyRoutes } from "@/modules/vocabulary/routes";
import { knowledgeRoutes } from "@/modules/knowledge/routes";
import { slotRoutes } from "@/modules/slot-assignments/routes";
import { wechatRoutes } from "@/modules/integrations/wechat-routes";
import { calendarConnectRoutes } from "@/modules/integrations/calendar-connect";
import { activitiesRoutes } from "@/modules/activities/routes";
import { siteCountsRoutes } from "@/modules/site-counts/routes";
import { tripsRoutes } from "@/modules/trips/routes";
import { tripGroupsRoutes } from "@/modules/trip-groups/routes";
import { loansRoutes } from "@/modules/loans/routes";
import { practiceRoutes } from "@/modules/practice/routes";
import { teaEntriesRoutes } from "@/modules/tea-entries/routes";
import { skincareRoutes } from "@/modules/skincare/routes";
import { humorRoutes } from "@/modules/humor/routes";
import { wheelsRoutes } from "@/modules/wheels/routes";
import { oauthRoutes, wellKnownRoutes } from "@/modules/oauth/routes";
import { scoreboardRoutes } from "@/modules/scoreboard/routes";
import { coursesRoutes } from "@/modules/courses/routes";
import { blitzRoutes } from "@/modules/blitz/routes";
import { blogRoutes } from "@/modules/blog/routes";
import { blogReadingRoutes } from "@/modules/blog/reading-routes";
import { aiRoutes } from "@/modules/ai/routes";
import { readerNotesRoutes } from "@/modules/reader-notes/routes";
import { artDeskRoutes } from "@/modules/art-desk/routes";
import { jaysRoomRoutes } from "@/modules/jays-room/routes";
import { createMcpRoutes } from "@/modules/mcp/routes";
import { isoDate } from "@/modules/shared/validators";
import { notFoundHandler, errorHandler } from "@/modules/shared/http-errors";
import { conditionalGet } from "@/modules/shared/conditional-get";
import { storageCap } from "@/modules/shared/storage-cap";
import { rejectNul } from "@/modules/shared/reject-nul";
import { crawlerPolicy, ROBOTS_TXT } from "@/modules/shared/crawler-policy";
import { getVersionInfo } from "@/modules/shared/version";
import { isAdminAuthed } from "@/modules/shared/admin-auth";

const app = new Hono();

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use("*", logger());

// SHAN-520: X-Robots-Tag on every response. Registered before conditionalGet
// on purpose — middleware unwinds in reverse, so first here means last out,
// which is the only position that sees the Response conditionalGet
// substitutes in. See modules/shared/crawler-policy.
app.use("*", crawlerPolicy);

app.use(
  "*",
  cors({
    origin: process.env.CORS_ORIGIN ?? "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    // X-If-Match is the proxy-safe alias for If-Match (SHAN-487): Vercel's
    // edge turns a real If-Match into a 412 against our weak ETags, after the
    // write has already committed. See readIfMatch in modules/blog/routes.ts.
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "If-Match",
      "X-If-Match",
      "If-None-Match",
      "X-Tea-Pin",
    ],
    // ETag is not a CORS-safelisted response header: without exposing it,
    // browser fetch() cannot read the validator and can never send it back.
    exposeHeaders: ["ETag"],
    credentials: true,
  })
);

// Conditional GET: tag every 200 JSON read with a weak ETag and answer a
// matching If-None-Match with 304. Must stay AFTER cors: hono/cors writes its
// headers before calling the next middleware, so registering it here is what
// lets the 304 substituted below inherit them. See modules/shared/conditional-get.
app.use("*", conditionalGet);

// Ahead of the two checks below, which answer before a route does: here another
// account is turned away for not being the owner, whatever it sent, and every
// answer is marked no-store. The module has its own size and NUL checks.
app.route("/api/jays-room", jaysRoomRoutes);

// SHAN-704: MCP server. Its tools replay requests against this same app
// in-process, with the caller's own Authorization header. Here for the same
// reason: a client without a valid token is told where to sign in, whatever it
// sent. It has its own limit and checks, and each replayed call gets them all.
app.route("/api/mcp", createMcpRoutes((req) => app.fetch(req)));

// What visitors may store, in every module. Before rejectNul, which reads the
// body: an oversized one is refused unread. After cors, like it.
app.use("*", storageCap);

// SHAN-553: a NUL byte in the URL or a JSON body is a 400, not the 500 that
// Postgres's "invalid byte sequence 0x00" turns into. After cors so the 400
// stays readable to a browser. See modules/shared/reject-nul.
app.use("*", rejectNul);

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------
app.get("/health", async (c) => {
  const version = getVersionInfo();
  try {
    const { getPool } = await import("@/db/client");
    await getPool().query("SELECT 1");
    return c.json({ status: "ok", timestamp: new Date().toISOString(), ...version });
  } catch (err) {
    console.error("Health check DB failure:", err);
    return c.json({ status: "unhealthy", timestamp: new Date().toISOString(), error: "database connection failed", ...version }, 503);
  }
});

// ---------------------------------------------------------------------------
// robots.txt
//
// SHAN-520: this used to 404, which robots.txt semantics read as "crawl
// anything". Kept here next to /health rather than in a module because, like
// /health, it is a property of the origin and not of any one feature.
// conditionalGet leaves it alone: it only tags application/json, so this
// answers with no ETag.
// ---------------------------------------------------------------------------
app.get("/robots.txt", (c) => c.text(ROBOTS_TXT));

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------
app.route("/api/auth", authRoutes);
app.route("/api/user-prefs", userPrefsRoutes);
app.route("/api/journal", journalRoutes);
app.route("/api/journal/reading", journalReadingRoutes);
app.route("/api/activities", activitiesRoutes);
app.route("/api/rng", rngRoutes);
app.route("/api/vocabulary", vocabularyRoutes);
app.route("/api/knowledge", knowledgeRoutes);
app.route("/api/slot-assignments", slotRoutes);
app.route("/api/trips", tripsRoutes);
app.route("/api/trip-groups", tripGroupsRoutes);
app.route("/api/loans", loansRoutes);
app.route("/api/site-counts", siteCountsRoutes);
app.route("/api/practice", practiceRoutes);
app.route("/api/tea-entries", teaEntriesRoutes);
app.route("/api/skincare", skincareRoutes);
app.route("/api/humor", humorRoutes);
app.route("/api/wheels", wheelsRoutes);
app.route("/api/scoreboard", scoreboardRoutes);
app.route("/api/courses", coursesRoutes);
app.route("/api/blitz", blitzRoutes);
app.route("/api/blog", blogRoutes);
app.route("/api/blog/reading", blogReadingRoutes);
app.route("/api/ai", aiRoutes);
app.route("/api/reader-notes", readerNotesRoutes);
app.route("/api/art-desk", artDeskRoutes);
// Sign-in for MCP connectors (Claude custom connectors): discovery documents,
// client registration and the code-for-token exchange. See modules/oauth.
app.route("/.well-known", wellKnownRoutes);
app.route("/api/oauth", oauthRoutes);
app.route("/api/integrations/wechat", wechatRoutes);
app.route("/api/integrations/calendar", calendarConnectRoutes);

// ---------------------------------------------------------------------------
// Admin — migrate vocabulary tables
// ---------------------------------------------------------------------------
app.post("/api/admin/migrate-vocabulary", async (c) => {
  if (!isAdminAuthed(c)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  try {
    const { getPool } = await import("@/db/client");
    const pool = getPool();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS vocab_words (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        word VARCHAR(255) NOT NULL,
        language VARCHAR(50) NOT NULL,
        definition TEXT,
        pronunciation VARCHAR(255),
        part_of_speech VARCHAR(50),
        example_sentence TEXT,
        labels JSONB DEFAULT '[]'::jsonb,
        ai_metadata JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS vocab_words_language_idx ON vocab_words (language);
      CREATE INDEX IF NOT EXISTS vocab_words_created_at_idx ON vocab_words (created_at);

      CREATE TABLE IF NOT EXISTS vocab_connections (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        from_word_id UUID NOT NULL REFERENCES vocab_words(id) ON DELETE CASCADE,
        to_word_id UUID NOT NULL REFERENCES vocab_words(id) ON DELETE CASCADE,
        connection_type VARCHAR(50) NOT NULL,
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS vocab_connections_from_idx ON vocab_connections (from_word_id);
      CREATE INDEX IF NOT EXISTS vocab_connections_to_idx ON vocab_connections (to_word_id);
      CREATE UNIQUE INDEX IF NOT EXISTS vocab_connections_unique ON vocab_connections (from_word_id, to_word_id, connection_type);
    `);
    // Add category column if missing (migration for knowledge feature)
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='vocab_words' AND column_name='category') THEN
          ALTER TABLE vocab_words ADD COLUMN category VARCHAR(100) NOT NULL DEFAULT 'vocabulary';
          CREATE INDEX IF NOT EXISTS vocab_words_category_idx ON vocab_words (category);
        END IF;
      END $$;
    `);
    // SHAN-188: knowledge_comments — drizzle-kit push has silently no-op'd schema
    // additions before (SHAN-159), so create the table here as a safety net.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS knowledge_comments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        entry_id UUID NOT NULL REFERENCES vocab_words(id) ON DELETE CASCADE,
        parent_comment_id UUID,
        author_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        content TEXT NOT NULL,
        edited_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS knowledge_comments_entry_idx ON knowledge_comments (entry_id);
    `);
    return c.json({ ok: true, message: "Vocabulary/Knowledge tables created" });
  } catch (err: any) {
    // SHAN-351: log the real error server-side; never leak raw driver/DB
    // internals in the response body (matches SHAN-344/346 + the global
    // errorHandler in modules/shared/http-errors).
    console.error("[admin] migrate-vocabulary failed:", err);
    return c.json({ error: "Migration failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Admin — manual trigger for ingestion
// NOTE (Task 6.2): generate/:date and generate-only/:date endpoints removed;
// they depended on decommissioned generate-daily cron module.
// ---------------------------------------------------------------------------
const adminDateParamSchema = z.object({ date: isoDate });

// Debug: ingest only (fast, should finish within 30s)
app.get("/api/admin/ingest/:date", zValidator("param", adminDateParamSchema), async (c) => {
  if (!isAdminAuthed(c)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  const { date } = c.req.valid("param");
  try {
    const { ingestActivities } = await import("@/cron/ingest");
    const ingested = await ingestActivities(date);
    return c.json({ ok: true, date, ingested });
  } catch (err: any) {
    // SHAN-351: log real error server-side; return a safe generic message.
    console.error(`[admin] Ingest failed for ${date}:`, err);
    return c.json({ error: "Ingestion failed" }, 500);
  }
});

// Debug: test LLM fallback chain
app.get("/api/admin/test-llm", async (c) => {
  if (!isAdminAuthed(c)) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  try {
    const { generateText } = await import("@/modules/shared/llm");
    const { withOwnerPaying } = await import("@/modules/shared/paid-budget");
    const result = await withOwnerPaying(() =>
      generateText({
        system: "You are a helpful assistant.",
        prompt: "Say hello in one sentence.",
        maxTokens: 50,
      }),
    );
    return c.json({ ok: true, text: result.text, usage: result.usage });
  } catch (err: any) {
    // SHAN-351: LLM-chain-exhaustion errors embed upstream provider bodies
    // (incl. API keys). Log server-side; return a safe generic message only.
    console.error(`[admin] test-llm failed:`, err);
    return c.json({ error: "LLM test failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Fallthrough handlers — keep unmatched routes and uncaught errors on the same
// JSON { error } shape as every real route (see modules/shared/http-errors).
// ---------------------------------------------------------------------------
app.notFound(notFoundHandler);
app.onError(errorHandler);

export default app;
