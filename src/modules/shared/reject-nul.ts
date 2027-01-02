import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

/**
 * Rejects any request carrying a NUL byte with a 400 (SHAN-553).
 *
 * Postgres `text` and `jsonb` cannot store the 0x00 byte. A NUL that reaches a
 * query makes the driver throw `invalid byte sequence for encoding "UTF8":
 * 0x00`, and `errorHandler` reports that as a 500. Found on prod in a debug
 * probe: `GET /api/blog/posts?q=%00`, `?tag=%00` and `/api/courses/%00` all
 * answered 500 to an unauthenticated caller, while the routes whose zod schema
 * happened to regex-check the value (blog slug, trip slug) already said 400.
 * That was luck, not policy, and every JSON write body had the same hole.
 *
 * Checked here once rather than in each schema so a new route cannot forget.
 * The response is the same `{ error, details }` envelope `zod-validator.ts`
 * produces, so clients handle it like any other validation failure.
 */

/** A NUL can only reach the URL percent-encoded; HTTP forbids the raw byte. */
const ENCODED_NUL = /%00/i;

/** How many lists and objects may sit inside one another. The deepest body a route takes, a course, is about 12. */
export const MAX_JSON_DEPTH = 64;

/** Reads the text once, before anything parses it. */
export function nestsTooDeep(json: string): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const char = json[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") {
      if (++depth > MAX_JSON_DEPTH) return true;
    } else if (char === "]" || char === "}") depth--;
  }
  return false;
}

export function depthRejection(c: Context) {
  const message = `Lists and objects go more than ${MAX_JSON_DEPTH} levels deep`;
  return c.json({ error: `Validation failed: ${message}`, details: [{ message }] }, 400);
}

interface Visit {
  value: unknown;
  key: string | number;
  parent: Visit | null;
}

/**
 * Dot-joined path of the first string or key holding a NUL, `""` for the
 * root value, or `null` when the value is clean. Same path format as
 * `formatValidationIssues`, so a client can key a form field off it.
 *
 * One step per value, and the path is put together only when there is one.
 */
export function findNul(root: unknown, count = { steps: 0 }): string | null {
  return findText(root, (text) => text.includes("\0"), count);
}

/** The same for half of a character pair, which a jsonb column refuses. */
export function findHalfPair(root: unknown): string | null {
  return findText(root, (text) => !text.isWellFormed(), { steps: 0 });
}

function findText(root: unknown, bad: (text: string) => boolean, count: { steps: number }): string | null {
  const todo: Visit[] = [{ value: root, key: "", parent: null }];
  for (let visit = todo.pop(); visit; visit = todo.pop()) {
    count.steps++;
    const { value, key } = visit;
    if ((typeof key === "string" && bad(key)) || (typeof value === "string" && bad(value))) {
      const path: string[] = [];
      for (let at = visit; at.parent; at = at.parent) {
        count.steps++;
        path.push(String(at.key).replace(/\0/g, "\\u0000"));
      }
      return path.reverse().join(".");
    }
    // Last in, first out: pushed from the end, so they are taken in order.
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) todo.push({ value: value[i], key: i, parent: visit });
    } else if (value !== null && typeof value === "object") {
      for (const [name, child] of Object.entries(value).reverse()) todo.push({ value: child, key: name, parent: visit });
    }
  }
  return null;
}

/**
 * The 400 for a NUL at `path`. Exported for the multipart routes that store
 * text fields (trips), since this middleware never reads a multipart body.
 */
export function nulRejection(c: Context, path?: string) {
  return textRejection(c, "Contains a NUL byte, which cannot be stored", path);
}

export function halfPairRejection(c: Context, path?: string) {
  return textRejection(c, "Contains half of a character pair, which cannot be stored", path);
}

function textRejection(c: Context, message: string, path = "") {
  // The keys in it are as long as the sender made them.
  const at = path.length > 200 ? `${path.slice(0, 200)}…` : path;
  const detail = at ? { path: at, message } : { message };
  return c.json({ error: `Validation failed: ${at ? `${at}: ` : ""}${message}`, details: [detail] }, 400);
}

/** Set when the JSON spells a character that only counts as one of two. */
export const SPELLS_PAIRS = "spellsPairs" as never;

/**
 * For a route that parses its body as JSON without a validator for the type:
 * a body that calls itself a form has not been through rejectNul. Throws for
 * what that refuses, and for what is not JSON.
 */
export async function readJson(c: { req: { text: () => Promise<string> } }): Promise<unknown> {
  const text = await c.req.text();
  if (nestsTooDeep(text)) throw new SyntaxError("nested too deep");
  const body: unknown = JSON.parse(text);
  if (text.includes("\\u0000") && findNul(body) !== null) throw new SyntaxError("contains a NUL byte");
  return body;
}

export const rejectNul = createMiddleware(async (c, next) => {
  if (ENCODED_NUL.test(c.req.url)) return nulRejection(c, "url");

  // Whatever the type says, unless it is a form: some routes parse the body as
  // JSON without asking. The body is read through `c.req.text()` so Hono's body cache
  // hands the same bytes to the handler's `c.req.json()`. Multipart bodies are
  // never touched: once `text` is cached, Hono rebuilds `formData()` from it
  // without the Content-Type boundary and the upload fails to parse. A route
  // that stores multipart text checks it itself with findNul (trips, SHAN-602).
  const contentType = c.req.header("Content-Type") ?? "";
  if (c.req.raw.body && !/^\s*(multipart\/|application\/x-www-form-urlencoded)/i.test(contentType)) {
    let body: unknown;
    try {
      const text = await c.req.text();
      if (nestsTooDeep(text)) return depthRejection(c);
      if (/\\u[dD][89a-fA-F]/.test(text)) c.set(SPELLS_PAIRS, true as never);
      // JSON has no other way to spell one.
      if (!text.includes("\\u0000")) return next();
      body = JSON.parse(text);
    } catch (error) {
      // Over the limit that storageCap set: its answer, not the route's.
      if (error instanceof Error && error.name === "BodyLimitError") throw error;
      // Malformed or empty JSON is the route validator's call, not ours.
      return next();
    }
    const hit = findNul(body);
    if (hit !== null) return nulRejection(c, hit || undefined);
  }

  return next();
});
