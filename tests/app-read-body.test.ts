// How each route that reads a body itself takes one that is broken, too large
// or not what its type says.
import { SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.JWT_SECRET = "test-secret-min-32-bytes-long-xxxx";
const ME = "00000000-0000-4000-8000-000000000001";
const ID = "00000000-0000-4000-8000-000000000002";
const m = vi.hoisted(() => ({ owner: false, stored: vi.fn(async () => { throw new Error("stored"); }) }));
vi.mock("@/db/client", () => ({ getPool: vi.fn(), getDb: () => ({}), pool: { get: vi.fn() }, db: {} }));
vi.mock("@/cron/ingest", () => ({ ingestActivities: vi.fn() }));
vi.mock("@/modules/shared/llm", () => ({ generateText: vi.fn() }));
vi.mock("@/modules/shared/stored-by-others", () => ({ storedByOthers: async () => ({ total: 0, byAccount: new Map() }) }));
vi.mock("@/modules/courses/repo", async (original) => ({
  ...(await original<object>()),
  isSiteOwner: async () => m.owner,
  getCourseById: async () => ({ id: ID, userId: ME }),
  upsertCover: m.stored,
}));
vi.mock("@/modules/oauth/repo", async (original) => ({
  ...(await original<object>()),
  countClients: async () => 0,
  getClient: m.stored,
  createClient: m.stored,
}));
vi.mock("@/modules/trips/repo", async (original) => ({
  ...(await original<object>()),
  getTripBySlug: async () => ({ slug: "a", ownerId: ME }),
  withTripCreateLock: m.stored,
  updateTripBySlug: m.stored,
}));
vi.mock("@/modules/trip-groups/repo", async (original) => ({
  ...(await original<object>()),
  getGroupBySlug: async () => ({ id: ID }),
  isMember: async () => true,
}));
vi.mock("@/modules/journal/access-middleware", async (original) => ({
  ...(await original<object>()),
  requireJournalMembership: async (_c: unknown, next: () => Promise<void>) => next(),
}));

const { default: app } = await import("@/app");
const { __resetRegisterLimit } = await import("@/modules/oauth/routes");
const { MAX_JSON_DEPTH } = await import("@/modules/shared/reject-nul");

const token = await new SignJWT({ userId: ME })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("1h")
  .sign(new TextEncoder().encode(process.env.JWT_SECRET));

const FORM = "multipart/form-data; boundary=x";
const send = async (method: string, path: string, body: BodyInit, type = FORM, headers: Record<string, string> = {}) => {
  const res = await app.request(path, {
    method,
    headers: { "Content-Type": type, Authorization: `Bearer ${token}`, ...headers },
    body,
    duplex: "half",
  } as RequestInit);
  return { status: res.status, text: await res.text() };
};
const inPieces = (text: string) =>
  new ReadableStream({
    start(c) {
      for (let i = 0; i < text.length; i += 65_536) c.enqueue(new TextEncoder().encode(text.slice(i, i + 65_536)));
      c.close();
    },
  });

beforeEach(() => {
  m.owner = false;
  m.stored.mockClear();
  __resetRegisterLimit();
});

const lesson = (title: string) => ({ units: [{ title, lessons: [{ title: "a", steps: [{ type: "recite", prompt: "a", answer: "a" }] }] }] });
/** Each place that parses JSON whatever the type says: a good body around some text, and its refusal of a bad one. */
const READS_JSON: [string, string, string, (text: string) => object, string][] = [
  ["app sign-up", "POST", "/api/oauth/register", (client_name) => ({ redirect_uris: ["https://a.example/b"], client_name }), "invalid_client_metadata"],
  ["app approval", "POST", "/api/oauth/authorize", (state) => ({ client_id: ID, decision: "allow", state }), "Malformed approval"],
  ["code exchange", "POST", "/api/oauth/token", (code) => ({ grant_type: "authorization_code", client_id: ID, code }), "unsupported_grant_type"],
  ["lesson check", "POST", "/api/courses/content/validate", lesson, "not valid JSON"],
  ["trip upload", "POST", "/api/trips", (title) => ({ html: "<p>a</p>", title }), "Invalid JSON body"],
  ["trip change", "PATCH", "/api/trips/a", (title) => ({ html: "<p>a</p>", title }), "Invalid JSON body"],
];

describe("JSON in a body that calls itself a form", () => {
  // Spelled so that the trip routes, which look for a form first, take it for JSON.
  const TYPE = "Multipart/Form-Data; boundary=x; was=application/json";

  it.each(READS_JSON)("%s", async (_name, method, path, body, refusal) => {
    m.owner = path.includes("trips");
    const good = await send(method, path, JSON.stringify(body("a")), TYPE);
    expect(good.text).not.toContain(refusal);

    m.stored.mockClear();
    const nul = await send(method, path, JSON.stringify(body("a\0")), TYPE);
    expect(nul.text).toContain(refusal);
    const deep = JSON.stringify(body("a")).replace(/}$/, `,"x":${"[".repeat(MAX_JSON_DEPTH)}${"]".repeat(MAX_JSON_DEPTH)}}`);
    expect((await send(method, path, deep, TYPE)).text).toContain(refusal);
    expect(nul.status).toBe(path.includes("validate") ? 200 : 400);
    expect(m.stored).not.toHaveBeenCalled();
  });

  it.each(READS_JSON.filter(([, , path]) => !path.includes("trips")))("%s, over the limit and in pieces", async (_name, method, path, body) => {
    const res = await send(method, path, inPieces(JSON.stringify(body("a".repeat(6_500_000)))), TYPE, { "Transfer-Encoding": "chunked" });
    expect(res.status).toBe(413);
    expect(m.stored).not.toHaveBeenCalled();
  });
});

it("a url-encoded form over the limit and in pieces is a 413 too", async () => {
  const res = await send("POST", "/api/oauth/token", inPieces(`a=${"a".repeat(1_100_000)}`), "application/x-www-form-urlencoded", { "Transfer-Encoding": "chunked" });
  expect(res.status).toBe(413);
});

it("a url-encoded form is not read as JSON", async () => {
  // Both would be a 400 from the JSON checks.
  for (const text of ["[".repeat(MAX_JSON_DEPTH + 1), '"\\u0000"']) {
    const res = await send("POST", "/api/oauth/token", text, "application/x-www-form-urlencoded");
    expect(res.text).toContain("unsupported_grant_type");
  }
});

describe("a multipart body that cannot be read", () => {
  it.each([
    ["course cover", "PUT", `/api/courses/${ID}/cover`],
    ["journal image", "POST", "/api/journal/images"],
    ["trip-group photo", "POST", "/api/trip-groups/abc/itinerary/photos"],
    ["trip upload", "POST", "/api/trips"],
    ["trip change", "PATCH", "/api/trips/a"],
  ])("%s", async (_name, method, path) => {
    m.owner = path.startsWith("/api/trips");
    for (const body of ["not a form", '--x\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\ncut off']) {
      const res = await send(method, path, body);
      expect(res).toEqual({ status: 400, text: '{"error":"The multipart form could not be read"}' });
    }
    expect(m.stored).not.toHaveBeenCalled();
  });
});

describe("the connector", () => {
  const post = (body: BodyInit, headers: Record<string, string> = {}) => send("POST", "/api/mcp", body, "application/json", headers);

  it("answers a connection that breaks in the middle with a parse error", async () => {
    let n = 0;
    const body = new ReadableStream({ pull: (c) => (n++ ? c.error(new Error("gone")) : c.enqueue(new TextEncoder().encode('{"jsonrpc"'))) });
    const res = await post(body, { "Content-Length": "500" });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).error.code).toBe(-32700);
  });

  it("takes a body up to its limit, and not one byte more", async () => {
    const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
    expect(JSON.parse((await post(ping.padEnd(1_000_000))).text)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await post(ping.padEnd(1_000_001), { "Content-Length": "1000001" })).status).toBe(413);
    expect((await post(inPieces(ping.padEnd(1_000_001)), { "Transfer-Encoding": "chunked" })).status).toBe(413);
  });

  it("checks the depth of what it was sent", async () => {
    const res = await post(`{"jsonrpc":"2.0","id":1,"method":"ping","x":${"[".repeat(MAX_JSON_DEPTH)}${"]".repeat(MAX_JSON_DEPTH)}}`);
    expect(res.status).toBe(400);
    expect(res.text).toContain("levels deep");
  });
});

describe("half of a character pair", () => {
  const json = (path: string, body: string) => send("POST", path, body, "application/json");

  it("is a 400 that names the field", async () => {
    const res = await json("/api/auth/tokens", '{"name":"a\\ud800","scopes":[]}');
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).details).toEqual([{ path: "name", message: "Contains half of a character pair, which cannot be stored" }]);
    const tags = await json("/api/courses", '{"title":"a","url":"https://a.example/","tags":["ok","\\uDC00b"]}');
    expect(tags.status).toBe(400);
    expect(JSON.parse(tags.text).details[0].path).toBe("tags.1");
  });

  it("is fine as a whole pair, and where the field drops a half itself", async () => {
    expect((await json("/api/auth/tokens", '{"name":"\\ud83d\\ude00","scopes":[]}')).text).not.toContain("character pair");
    const position = '{"progress":0.5,"anchor":{"block":1,"offset":0,"text":"cut \\ud83d"}}';
    expect((await send("PUT", "/api/blog/reading/abc", position, "application/json")).text).not.toContain("character pair");
    expect((await json("/api/courses/content/validate", JSON.stringify(lesson("cut \ud83d")))).text).toContain('"ok":true');
  });
});
