// What a body that fails validation may cost: the work it causes, counted, and
// the size of the answer. One route of each kind.
import { readdirSync, readFileSync } from "node:fs";
import { SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

process.env.JWT_SECRET = "test-secret-min-32-bytes-long-xxxx";
vi.mock("@/db/client", () => ({ getPool: vi.fn(), getDb: () => ({}), pool: { get: vi.fn() }, db: {} }));
vi.mock("@/cron/ingest", () => ({ ingestActivities: vi.fn() }));
vi.mock("@/modules/shared/llm", () => ({ generateText: vi.fn() }));
vi.mock("@/modules/courses/repo", async (original) => ({ ...(await original<object>()), isSiteOwner: async () => true }));

const { default: app } = await import("@/app");
const { ENOUGH_ISSUES } = await import("@/modules/shared/zod-bounds");
const { containsInFlightUpload } = await import("@/modules/shared/validators");
const { normalizeAnswer, validateCourseContent } = await import("@/modules/courses/content-schema");

const token = await new SignJWT({ userId: "00000000-0000-4000-8000-000000000001" })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("1h")
  .sign(new TextEncoder().encode(process.env.JWT_SECRET));

const list = (item: string, length: number) => `[${Array(length).fill(item).join(",")}]`;
const post = async (path: string, body: string) => {
  const res = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body,
  });
  return { status: res.status, text: await res.text() };
};

let checked = 0;
for (const type of [z.ZodString, z.ZodEnum, z.ZodObject, z.ZodUnion, z.ZodDiscriminatedUnion]) {
  const prototype = type.prototype as unknown as { _parse: (...args: unknown[]) => unknown };
  const parse = prototype._parse;
  prototype._parse = function (...args) {
    checked++;
    return parse.apply(this, args);
  };
}
beforeEach(() => void (checked = 0));

const UNITS = `{"units":${list("{}", 150_000)}}`;
const throughConnector = (path: string, body: string) =>
  `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"api_write","arguments":{"method":"POST","path":"${path}","body":${body}}}}`;
const manySteps = list(`{"title":"a","steps":${list("{}", 50)}}`, 50);

describe("a body that fails validation", () => {
  it.each([
    ["the shared validator", "/api/auth/tokens", `{"name":"a","scopes":${list("0", 450_000)}}`, 400],
    ["lists of an allowed length, one in another", "/api/practice/plans", `{"title":"a","days":${list(`{"label":"a","blocks":${manySteps}}`, 6)}}`, 400],
    ["a value it would quote", "/api/auth/tokens", `{"name":"a","scopes":["${"x".repeat(900_000)}"]}`, 400],
    ["keys it would quote", "/api/courses/content/validate", `{${Array.from({ length: 40_000 }, (_, i) => `"k${i}":0`).join(",")}}`, 200],
    ["the lesson check", "/api/courses/content/validate", UNITS, 200],
    ["app sign-up", "/api/oauth/register", `{"redirect_uris":${list("0", 450_000)}}`, 400],
    ["the connector", "/api/mcp", throughConnector("/api/courses/content/validate", UNITS), 200],
    ["an unknown method", "/api/mcp", `{"jsonrpc":"2.0","id":1,"method":"${"x".repeat(900_000)}"}`, 200],
    ["a tool's own arguments", "/api/mcp", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"whoami","arguments":{${Array.from({ length: 40_000 }, (_, i) => `"k${i}":0`).join(",")}}}}`, 200],
  ])("%s", async (_name, path, body, status) => {
    const res = await post(path, body);
    expect(res.status).toBe(status);
    expect(res.text).toMatch(/error|issues|isError/);
    expect(res.text.length).toBeLessThan(20_000);
    expect(checked).toBeLessThan(5_000);
  });

  it("still says how many faults there are, and lists the first", async () => {
    const res = JSON.parse((await post("/api/practice/plans", `{"title":"a","days":${list("{}", 60)}}`)).text);
    expect(res.details).toHaveLength(50);
    expect(res.details[0]).toEqual({ path: "days.0.label", message: "Required" });
    expect(res.error).toContain("(+55 more)");
  });
});

it("a plan has one limit for all its lists together", async () => {
  const days = list(`{"label":"a","blocks":${list(`{"title":"a","steps":${list('{"text":"a"}', 50)}}`, 50)}}`, 2);
  const res = await post("/api/practice/plans", `{"title":"a","days":${days}}`);
  expect(res.status).toBe(400);
  expect(res.text).toContain("at most 3000 blocks and steps");
});

describe("a limit on a list or a string", () => {
  const seen = vi.fn(() => true);
  beforeEach(() => seen.mockClear());

  it("ends the check of a value that is over it", async () => {
    const items = z.array(z.number().refine(seen)).max(3, "Three");
    expect(items.safeParse([1, 2, 3, 4]).error?.issues).toMatchObject([{ code: "too_big", maximum: 3, message: "Three" }]);
    expect((await z.array(z.number().refine(seen)).length(3).safeParseAsync([1, 2, 3, 4])).error?.issues).toHaveLength(1);
    const text = z.string().trim().max(3).refine(seen);
    expect(text.safeParse("abcd").error?.issues).toMatchObject([{ code: "too_big", maximum: 3, type: "string" }]);
    expect(seen).not.toHaveBeenCalled();
    expect(items.parse([1, 2, 3])).toEqual([1, 2, 3]);
    expect(text.parse("  abc  ")).toBe("abc");
    expect(z.string().max(3).trim().safeParse("  abc  ").success).toBe(false);
  });

  it("stops going into lists once there are faults enough", () => {
    const result = z.array(z.array(z.number().refine(seen))).safeParse(Array(1000).fill([1, "x"]));
    expect(result.error?.issues).toHaveLength(ENOUGH_ISSUES);
    expect(seen).toHaveBeenCalledTimes(ENOUGH_ISSUES);
  });

  it("is on every list a schema has", () => {
    const without: string[] = [];
    for (const file of readdirSync("src/modules", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))) {
      const source = readFileSync(`src/modules/${file}`, "utf8");
      for (const { index } of source.matchAll(/\.array\(/g)) {
        let at = index + ".array(".length;
        for (let open = 1; open; at++) open += source[at] === "(" ? 1 : source[at] === ")" ? -1 : 0;
        if (!/^\s*(\.min\([^)]*\)\s*)?\.(max|length)\(/.test(source.slice(at))) without.push(`${file}: ${source.slice(index, at)}`);
      }
    }
    expect(without).toEqual([]);
  });
});

it("long runs of one character cost one pass", () => {
  const start = performance.now();
  expect(containsInFlightUpload("![".repeat(200_000))).toBe(false);
  expect(normalizeAnswer(`${".".repeat(200_000)}x`)).toHaveLength(200_001);
  expect(normalizeAnswer("Paris?!.")).toBe("paris");
  const code = `${" ".repeat(200_000)}x`;
  const step = { type: "recite", prompt: "a", answer: "a", code };
  expect(validateCourseContent({ units: [{ title: "a", lessons: [{ title: "a", steps: [step] }] }] }).ok).toBe(false);
  // Milliseconds; 20 seconds and more when each character starts over.
  expect(performance.now() - start).toBeLessThan(5_000);
});
