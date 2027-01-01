# `modules/knowledge` — module notes

Free-form text → structured flashcard entries, persisted into the shared `vocabWords` table.

## What lives here

- `classifier.ts` — single LLM call that returns `ClassificationResult` (word/language/definition/...) plus an optional `source` provenance object. Pinned to `claude-haiku-4-5-20251001`, called with `fast: true` (2026-11-17): Anthropic first if usable, then Groq gpt-oss in JSON mode with low reasoning, then Gemini. Measured: ~0.8s per note on Groq, versus 66-123s per note on 2026-11-17 when every note paid a no-credits Anthropic 400 and then waited out Gemini 3.6 Flash's 60s timeout (retried in place). `modules/shared/llm.ts` now skips a provider for a while after an account error (15 min), a quota 429 (15 min) or a timeout (5 min), and never retries a timeout in place. Classification quality on Groq is a notch below Haiku (e.g. "zh" instead of "chinese"); topping up Anthropic credits brings Haiku back automatically within 15 minutes.
- Callers wait on `POST /notes`: Nibbler's nibble-api forwards every saved vocab word here from a retrying outbox with a 90s timeout. There is no cross-request dedup (below), so a request the caller gives up on still creates its card and the caller's retry creates another. Keep the classifier well under that timeout.
- `routes.ts` — the public API. The interesting endpoint is `POST /notes`; the rest (`GET/POST/PUT/DELETE /entries`, `/categories`, etc.) is straightforward CRUD against `vocabWords`.
- `terms.ts` (SHAN-712) — `GET /terms`, the glossary the reading surfaces underline from: every card with a definition, newest first, as `{id, word, match[], definition, ...}`. `termMatches` cleans a card's word into the strings it answers to (drops a `[tag]`, takes a short label before `": "`, adds a one-token parenthesized short form like `(DSAR)`, drops anything over 48 chars or 5 words, and since SHAN-717 drops a lone everyday English function word like "your", which would otherwise be underlined in nearly every post); a string two cards share goes to the newer one. A placeholder definition ("na", "TBD", "-") counts as none, so that card is not a term. The browser does the matching (shaneFrontend `lib/knowledge-terms.ts`), so a rule change here changes what gets underlined everywhere.
- `bilibili.ts` — fire-and-forget hook that re-publishes new entries to a Bilibili integration. Treat its return value as discardable; never `await` it in a request path.
- `category.ts` — **categories are stored trimmed and lowercase, and read in any casing** (owner request, 2026-12-19). An iPhone capitalizes the Category field, and a card saved as "Dance" fell out of the Dance filter and showed a second Dance pill. Every write lowercases: `categoryField` in the POST and PUT `/entries` schemas (before the 409 and SHAN-741 key checks, so "Dance" and "dance" are one key), and `normalizeCategory` on the classifier's answer, which covers `POST /notes` and cards from journal and reader notes. Every read compares `categoryKey()` = `lower(trim(category))`: `?category=` and the deck's `categories` through `inCategories` (`entry-filters.ts`), and `GET /categories` and the deck's per-category counts group by it (the deck's cards carry the same lowercase name, so the recite page's category chips match them), so a row written before the rule still matches and lists once. Prod held only lowercase categories when this shipped, so nothing was migrated. A new write path for `category` takes `categoryField` or `normalizeCategory`. The trade-off: `vocab_words_category_created_idx` (SHAN-410) indexes the raw column, so `?category=` no longer uses it; fine at a few hundred cards, and an expression index on `lower(trim(category))` would bring it back.

## `POST /notes` is the only non-CRUD entry point

Three accepted request shapes (zod `union` of `.strict()` objects so `text + notes` together fails the union):

```
{ text }                          // legacy single
{ text, source }                  // single with provenance hint
{ notes: [{ text, source? }, …] } // batch (1–50)
```

`source` is `string | { app?, book?, author?, location?, rawContext? }`. Strings collapse to `{ app: <string> }`. The classifier ALSO extracts source from the text itself; in `mergeSource`, caller-supplied fields beat classifier-extracted fields per spec.

Response is always `{ entries: Entry[] }`. Partial-batch failures return `207 Multi-Status` with `failures: [{ index, text, error }]`. Total LLM-chain exhaustion returns `502`. Don't add a 409 path — cross-request dedup was deliberately removed when the Nibbler ingest contract shipped (same word from two books = two entries with different `source`).

## Recite (SHAN-575): `recite.ts` + `recite-routes.ts`

`POST /recite/deck {location, categories?, search?, memorizedAt?, includeMemorized?}` saves the place to `practice_locations` (upsert, the list practice mode uses) and (site owner only, as are recite and dance) returns the owner's recitable cards (created by them, or legacy ownerless) that match the filters and are NOT memorized there (unless `includeMemorized`), `ORDER BY random()`, plus `matched` (how many cards the filters match at any place, so the client can tell "nothing in this filter" from "all of it is memorized here") and per-category `{total, remaining}` over all recitable cards, whatever the filters. `POST /entries/:id/recite {location, answer, attempt}` grades the typed definition; a pass appends the saved location's canonical name to `memorization_locations` under the same `FOR UPDATE` lock as `PUT /entries/:id` and practice's vocab SRS, a miss writes nothing and returns `hints[attempt-1]` (example or topics, opening words, word shapes).

- **Recitable** = has a definition OR is a dance card (`recitable()`), in the deck query and the per-category counts alike.
- **`entry-filters.ts`** holds `inCategories`, `matchesSearch`, `memorizedAt` and `notMemorizedAt`. GET /entries uses them for `?category=`, `?search=`, `?location=` and `?excludeLocation=`, and the deck uses the same four, so browse and recite can't disagree about which cards a filter means ("Recite these" on /knowledge deals exactly the list on screen). Change a filter there and both move; `tests/modules/knowledge/entries-routes.test.ts` pins the browse side and `category.test.ts` the category SQL.
- **Dance cards** (owner request, `dance.ts`): category `dance`, trimmed, any casing (`isDanceCategory` in JS, `isDanceSql()` in SQL; the frontend's `isDanceCard` is the same rule). No model sets it: the classifier only outputs vocabulary, coding or general, so the owner sets it by hand. A dance card's definition is a video link plus notes, so `/recite` 422s it ("Dance cards are danced, not typed") right after the ownership check, before any grading. `POST /entries/:id/dance {location}` records "Nailed it" instead: same ownership 403, 422 "This entry is not a dance card" for anything else, no definition needed.
- **`recordPlace(id, name)`** is the one write behind a typed pass and a dance mark. Under the row lock it reads the stored list, works out `added` (the place was not held in any casing), applies the delta and stamps through `vocabEditStamp`, so a repeat changes nothing, `updatedAt` included (SHAN-773). `/dance` returns `{memorizedAt, added, entry}`; the client offers Undo (PUT `removeMemorizationLocations`) only when `added` is true, so Undo never takes off a place practice or another tab recorded. The typed pass keeps its old response shape (no `added`).
- Grading order: near-verbatim (normalized Levenshtein >= 92%) passes with no model call; then `generateSmallText` (Groq gpt-oss-20b first, JSON mode, low reasoning); then local MiniLM cosine >= 0.78. Only when the local model also fails does the route 503.
- The prompt grades "defining facts", not "every fact". An every-fact prompt failed a correct dmesg paraphrase that left out "or controls" (measured on prod cards).
- **Miss feedback is filtered, not trusted.** The model names the missing content despite being told not to ("It does not mention the kernel ring buffer"); `feedbackLeaks` replaces any miss feedback containing a reference content word the learner did not type. Hints are the only sanctioned way to give the answer away.

## Auth contract

- Requires either a JWT (browser cookie/localStorage path) or a PAT with the `knowledge:write` scope. Anonymous → 401.
- JWTs bypass scope checks (the existing convention in `modules/auth/middleware.ts`).
- Ingest limit, per account with browser sessions counted: 30/min single, 5/min batch, separate buckets.
- Every other knowledge write is limited per PAT too (SHAN-604): card create/edit/delete/bulk-delete and connection create/delete share one 30/min bucket (`knowledge-entries-write`), enrich has its own 10/min one (`knowledge-enrich`, one LLM call per request, per account with browser sessions counted; `POST /entries` also takes `card-create-ai` for the same reason), comments have their own 30/min one (`knowledge-comments-write`). A new write route here takes one of these; `tests/modules/knowledge/write-rate-limits.test.ts` lists them.
- Recite has its own two: the deck 30/min (`knowledge-recite-deck`), and typed attempts 60/min (`knowledge-recite-attempts`, since an attempt can be a model call), which dance marks share: a mark is recite's analogue of a typed pass.
- `c.get("tokenId")` is set in middleware and logged per-request — useful for tracing which client ingested what.

## Classifier gotchas

- The prompt is in `classifier.ts` as a template literal — there's no escaping of newlines/backticks in the user text, only double-quotes. Theoretical prompt-injection risk; treat the model's output as untrusted and never feed it back into another prompt without revalidation. Acceptable for a single-user personal app, flag if surface area widens.
- The catch-all fallback returns a generic `general`-category entry with the full input as `definition`. That can be a 5000-char blob; if that ever shows up in the UI looking ugly, truncate in the fallback rather than relying on the model.
- The model is told to return `source: null` when the text has no provenance. If it returns a partially-populated object with everything null (rare), the route's `mergeSource` collapses that to `null` instead of saving an all-null record.

## DB notes

- `vocabWords.source` is `jsonb`, nullable, no default — existing rows are `null` because they predate the column.
- Per top-level CLAUDE.md, `drizzle-kit push --force` on startup CAN silently no-op when adding a column (SHAN-159). When pushing a schema change here, verify with `bun scripts/add-source-column.ts` style scripts or psql, and ALTER manually if the column never landed. This bit us on the original 2026-05-16 ship.

## Tests

`tests/modules/knowledge/` mocks `@/modules/shared/llm` so no real LLM calls — see `classifier.test.ts` and `notes-routes.test.ts` for the pattern. Both follow the `vi.hoisted` + mocked-drizzle pattern used everywhere else in this repo.
