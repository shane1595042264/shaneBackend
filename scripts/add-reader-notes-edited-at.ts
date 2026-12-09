/**
 * One-shot script to add reader_notes.edited_at on prod (SHAN-775), the stamp
 * PATCH /api/reader-notes/:id sets when an edit changes a note's content.
 *
 * Run only if drizzle-kit migrate on startup fails to apply 0055 for some
 * reason (the startup sanity check would crash the container on the missing
 * column first):
 *
 *   bun scripts/add-reader-notes-edited-at.ts
 *
 * Idempotent: ADD COLUMN IF NOT EXISTS.
 */
import { Client } from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL must be set");
  process.exit(1);
}

const client = new Client({ connectionString: url });
await client.connect();
try {
  await client.query(`ALTER TABLE "reader_notes" ADD COLUMN IF NOT EXISTS "edited_at" timestamp with time zone`);
  const after = await client.query(
    `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'reader_notes' AND column_name = 'edited_at'`
  );
  console.log("reader_notes.edited_at:", after.rows);
} finally {
  await client.end();
}
