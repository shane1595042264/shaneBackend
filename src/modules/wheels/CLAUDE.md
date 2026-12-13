# `modules/wheels` — module notes

Saved wheels for the Spin Wheel element (`/wheel` on the frontend). A wheel is a name plus an ordered list of entries, e.g. "Weekly dinner" with the dishes proposed that week. The spin happens in the browser; nothing about a spin is stored.

## Files

- `repo.ts` — Drizzle queries, every one scoped by `userId`.
- `routes.ts` — the API, mounted at `/api/wheels`.

## API

Every route, reads included: `requireAuth` + `requireScope("entries:write")`, like skincare and tea (SHAN-694). Browser JWTs bypass scopes. Writes also take the per-PAT `wheels-write` bucket, 60/min.

- `GET /` → `{ templates }`, most recently saved first by `(updated_at, id)`, at most 200 (`WHEEL_LIST_MAX`), no paging.
- `GET /:id` → Template, or 404 (missing and someone else's look the same).
- `POST /` `{ name, entries }` → 201 Template. A name the caller already uses, ignoring case → 409 `{ error, id }` with the existing template's id, so a client can offer to overwrite it with `PATCH`.
- `PATCH /:id` `{ name?, entries? }`, at least one. `entries` replaces the whole list. A rename onto another template's name → the same 409. 404 when missing.
- `DELETE /:id` → 204 (hard delete).

Template JSON: `{ id, name, entries, createdAt, updatedAt }`, timestamps as ISO strings.

Bounds: `name` trimmed 1..100; `entries` 1..100 items, each trimmed 1..200. A blank entry is a 400, not silently dropped. Repeats are kept on purpose (a repeated entry is a bigger slice).

## Rules worth keeping

- The table is `wheel_templates` (migration `0057`), unique index `(user_id, lower(name))`, index `(user_id, updated_at desc)`. Create uses `ON CONFLICT DO NOTHING` with no target (that index is the only unique besides the random pk) and then looks the clash up by `lower(name)`. A rename clash is caught as a 23505 and looked up the same way, excluding the row being renamed.
- `updatedAt` moves only when a patched value actually changes (`stampIfAnyChanged`, the SHAN-763 rule), so saving an untouched wheel does not reorder the list. `entries` is compared through `sql.param(value, column)`: a bare JS array in a `sql` template expands into a row constructor.
- Column references stay inside functions (no module-scope `wheelTemplates.col`).

## Tests

`tests/modules/wheels/` — `repo.test.ts` (mocked drizzle), `routes.test.ts` (mocked repo, real `requireScope`, faked `requireAuth` via `X-Test-User` / `X-Test-Scopes`), `app-mount.test.ts`.
