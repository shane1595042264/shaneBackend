import { expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/pg-proxy";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/db/client", async () => ({ db: drizzle((text, params) => run(text, params)) }));
const { checkPage, readPage, replacePage, writePage } = await import("@/modules/jays-room/repo");

it("writes in one statement that replaces the only row", async () => {
  run.mockResolvedValue({ rows: [[3, "ab", "2027-01-01 00:00:00+00"]] });
  run.mockClear();
  expect(await writePage("<p>")).toMatchObject({ size: 3, sha256: "ab" });
  expect(run).toHaveBeenCalledTimes(1);
  const [text] = run.mock.calls[0];
  expect(text).toMatch(/^insert into "owner_page".*on conflict \("id"\) do update set .*returning/s);
});

it("replaces the document in one statement, and only while it has the hash it was read with", async () => {
  run.mockResolvedValue({ rows: [[3, "ab", "2027-01-01 00:00:00+00"]] });
  run.mockClear();
  expect(await replacePage("cd", "<p>")).toMatchObject({ size: 3, sha256: "ab" });
  expect(run).toHaveBeenCalledTimes(1);
  const [text, params] = run.mock.calls[0];
  expect(text).toMatch(/^update "owner_page" set .* where encode\(sha256\(convert_to\("owner_page"\."html", 'UTF8'\)\), 'hex'\) = \$\d returning/s);
  expect(params).toEqual(["<p>", "cd"]);

  run.mockResolvedValue({ rows: [] });
  expect(await replacePage("cd", "<p>")).toBeNull();
});

it("the check never asks for the document", async () => {
  run.mockResolvedValue({ rows: [] });
  run.mockClear();
  expect(await checkPage()).toBeNull();
  expect(run.mock.calls[0][0]).not.toMatch(/select "html"|, "html"/);
});

// The server logs what is thrown here.
it("an error carries the database's code and nothing of the document", async () => {
  run.mockRejectedValue(Object.assign(new Error("row SECRET"), { code: "23514", detail: "SECRET" }));
  for (const ask of [() => writePage("SECRET"), () => replacePage("ab", "SECRET"), checkPage, readPage]) {
    const err = (await ask().catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("23514");
    expect(`${err.message}${err.stack}${JSON.stringify(err)}${err.cause}`).not.toContain("SECRET");
  }
});
