import { z } from "zod";

// Format check + calendar-validity check. The regex alone accepts month 13, Feb 30, day 99 —
// those slip through to Postgres and turn into 500s. Round-tripping through Date.UTC rejects
// any string whose components don't survive a calendar round trip. Introduced in SHAN-205 for
// journal routes; hoisted in SHAN-206 so admin/ingest, activities, and journal versionNumParam
// share one source of truth.
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
  .refine((s) => {
    const [y, m, d] = s.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    );
  }, "YYYY-MM-DD");

// SHAN-287: the markdown editor inserts `![alt](uploading-<rnd>-<ts>)` while an
// image upload is in flight, then swaps it for the real URL when the upload
// resolves. SHAN-264 gates the submit button client-side, but a PAT-using
// agent (or a future editor regression) can still POST content with the
// placeholder intact — the 2026-06-08 entry shipped that way. Reject server-
// side too. Pattern mirrors the token in markdown-editor.tsx (base36 + digits)
// but keeps the inner charset loose so it stays correct if the token shape
// changes.
const IN_FLIGHT_UPLOAD_TAIL = /\]\(uploading-[\w-]+\)/g;
export const IN_FLIGHT_UPLOAD_MESSAGE =
  "Image upload is still in flight — wait for the upload to finish and try again.";

export function containsInFlightUpload(content: string): boolean {
  // One pass: the tail first, then the image's opening since the last "]".
  for (const tail of content.matchAll(IN_FLIGHT_UPLOAD_TAIL)) {
    const alt = content.slice(content.lastIndexOf("]", tail.index - 1) + 1, tail.index);
    if (alt.includes("![")) return true;
  }
  return false;
}

// SHAN-398 (follow-up to SHAN-396): journal/tea markdown bodies persist to
// unbounded Postgres `text` columns. Without a cap, a PAT agent or a client
// regression can POST a multi-MB blob per row — a storage-abuse / payload-DoS
// vector. 100k chars is generous for a full wiki-blog entry (~20k words) while
// blocking runaway payloads. The bound is additive: no previously-valid body
// (all well under 100k) breaks.
export const MAX_MARKDOWN_BODY = 100_000;
export const MAX_MARKDOWN_BODY_MESSAGE =
  "Content is too long (max 100,000 characters).";

// SHAN-433: a whitespace-only string ("   ") has non-zero length, so a bare
// `.min(1)` lets it through and it persists as blank padding — or, on the
// knowledge/vocabulary ingest paths, gets shipped to the LLM classifier and
// burns tokens on garbage. Trimming BEFORE the min check rejects it with a 400,
// the same posture as journal (SHAN-431), tea (SHAN-432), loans (SHAN-428) and
// trip-groups (SHAN-427). These helpers live here so the knowledge and
// vocabulary write paths — which persist the same vocabWords columns — stay in
// lockstep, extending the length-bound parity SHAN-401 pinned to trimming too.

// Required free-text: strip incidental leading/trailing whitespace, then reject
// an empty / whitespace-only value. `max` is applied to the trimmed length.
export const trimmedRequired = (max: number) => z.string().trim().min(1).max(max);

// Optional free-text: strip padding; a value that is empty after trimming is
// treated as "not provided" (-> undefined) so we never persist blank padding
// and a PATCH of "   " is a no-op for that column rather than clearing it. The
// `max` bound is applied to the raw value first (bounds-first, matching
// SHAN-396) so an oversized blob is still a 400 regardless of surrounding ws.
export const trimmedOptional = (max: number) =>
  z
    .string()
    .max(max)
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      const t = v.trim();
      return t.length ? t : undefined;
    });

// trimmedOptional for a nullable column on an update route (SHAN-693): an
// explicit null clears the column, while "" / "   " stay a no-op as above.
// Without the null branch there was no value at all that could clear it.
export const trimmedClearable = (max: number) => trimmedOptional(max).or(z.null());

// Optional-nullable provenance string: trim, and collapse an empty (or
// whitespace-only) value to null so an all-blank hint isn't persisted. Distinct
// from trimmedOptional in that an explicit null survives as null (the field is
// nullish, e.g. a source object whose caller cleared one attribute).
export const trimmedNullish = (max: number) =>
  z
    .string()
    .max(max)
    .nullish()
    .transform((v) => {
      if (v === undefined || v === null) return v;
      const t = v.trim();
      return t.length ? t : null;
    });

// Optional array of short labels: trim each entry and drop any that are empty
// after trimming, so whitespace-only labels never persist. `maxLen` bounds each
// entry and `maxItems` the array size (SHAN-401 caps preserved).
export const trimmedLabels = (maxLen: number, maxItems: number) =>
  z
    .array(z.string().max(maxLen))
    .max(maxItems)
    .optional()
    .transform((v) => v?.map((s) => s.trim()).filter((s) => s.length > 0));

// SHAN-578: a string cut at a UTF-16 index (String.slice) can keep half of an
// emoji's surrogate pair. JSON.stringify writes that half as an escape like
// \ud83d, and Postgres rejects it in a jsonb column ("invalid input syntax for
// type json"), so the insert 500s. A `text` column would not throw, which is
// why this only bites jsonb. Dropping the half rather than substituting U+FFFD
// keeps the string a true substring of what it was cut from.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function dropLoneSurrogates(s: string): string {
  return s.replace(LONE_SURROGATE, "");
}

// SHAN-529: the numeric counterpart to isoDate above. `z.coerce.number().int()`
// accepts anything JS calls an integer, including 1e30 and 9223372036854775807,
// so an unbounded schema hands Postgres a value it cannot represent and the
// query throws — `invalid input syntax for type bigint: "1e+30"` for an OFFSET,
// `value "3000000000" is out of range for type integer` for a version_num
// comparison. Both surface as a 500, which reads as a server fault for what is
// really a bad request. Bounding here keeps the failure a 400 with a message.

// Largest value an int4 Postgres column (e.g. journal_versions.version_num,
// blog_versions.version_num) can hold. Any comparison above it throws.
export const PG_INT4_MAX = 2_147_483_647;

// Upper bound for the offset-paginated lists (knowledge entries, vocabulary
// words). 1,000,000 is 10,000 pages at the default size of 100 (2,000 at the
// 500 maximum) — orders of magnitude past any real dataset here — and stays
// inside int4, so it can never overflow the OFFSET parameter or anything
// derived from it. A deeper offset is a typo or a probe, not paging.
export const MAX_PAGE_OFFSET = 1_000_000;

// Offset for an offset-paginated list query. Coerced because it arrives as a
// query string.
export const pageOffset = z.coerce
  .number()
  .int()
  .min(0)
  .max(MAX_PAGE_OFFSET)
  .default(0);

// Positive integer destined for an int4 column, arriving as a query/path string.
export const int4PositiveParam = z.coerce.number().int().min(1).max(PG_INT4_MAX);

// Same bound for a JSON body field, which is already a number — no coercion, so
// a string body value still fails the type check as it does today.
export const int4Positive = z.number().int().min(1).max(PG_INT4_MAX);

// SHAN-595: any uuid arriving in a path, query or body. Postgres compares uuid
// values case-insensitively and always returns them lowercase, but zod's
// .uuid() accepts uppercase and passes it through unchanged, so a handler that
// compares the caller's id with a row id in JS (Set.has, ===) missed: an
// uppercase id for a row that exists came back "not found". Swift's
// UUID().uuidString and most Windows GUID tools emit uppercase. Lowercasing
// here makes every id canonical before handler code sees it. A test in
// tests/modules/shared/uuid-guard.test.ts fails on a raw z.string().uuid().
export const uuidId = (message?: string) =>
  z
    .string()
    .uuid(message)
    .transform((s) => s.toLowerCase());
