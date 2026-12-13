// The mocked-drizzle repo tests cannot tell whether the queries compile to the
// SQL we mean, so here the repo runs against a real drizzle instance whose
// client records each statement instead of sending it anywhere. No database.
import { describe, it, expect, vi, beforeEach } from "vitest";

const sent = vi.hoisted(() => ({ queries: [] as { text: string; values: unknown[] }[], rows: [] as unknown[] }));

vi.mock("@/db/client", async () => {
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const client = {
    query: async (q: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
      const text = typeof q === "string" ? q : q.text;
      const values = (typeof q === "string" ? params : (q.values ?? params)) ?? [];
      sent.queries.push({ text, values });
      return { rows: sent.rows, rowCount: sent.rows.length, fields: [] };
    },
  };
  return { db: drizzle(client as never) };
});

import { createHumorEntry, listHumorEntries, updateHumorEntry } from "@/modules/humor/repo";
import {
  createHumorPlaylist,
  deleteHumorPlaylist,
  listHumorPlaylists,
  updateHumorPlaylist,
} from "@/modules/humor/playlists-repo";

const ID = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  sent.queries.length = 0;
  sent.rows = [];
});

describe("humor repo SQL", () => {
  it("list: owner, filters, per-tag ilike, compound keyset, (created_at, id) desc", async () => {
    await listHumorEntries("u1", {
      limit: 20,
      source: "bank",
      status: "watched",
      q: "cat_",
      cursor: `2026-12-01T00:00:00.000Z_${ID}`,
    });
    const { text, values } = sent.queries[0];
    expect(text).toContain('"humor_entries"."user_id" = $1');
    expect(text).toContain('"humor_entries"."source" = $2');
    expect(text).toContain('"humor_entries"."status" = $3');
    for (const col of ["title", "note", "summary", "url"]) {
      expect(text).toContain(`"humor_entries"."${col}" ilike $`);
    }
    expect(text).toMatch(/exists \(select 1 from unnest\("humor_entries"\."tags"\) as t\(tag\) where t\.tag ilike \$\d+\)/);
    expect(text).toContain('("humor_entries"."created_at", "humor_entries"."id") < (coalesce(');
    expect(text).toMatch(/order by "humor_entries"\."created_at" desc, "humor_entries"\."id" desc limit \$\d+$/);
    expect(values.slice(0, 3)).toEqual(["u1", "bank", "watched"]);
    expect(values).toContain("%cat\\_%");
    expect(values.at(-1)).toBe(20);
  });

  it("create: ON CONFLICT (user_id, url) DO NOTHING RETURNING", async () => {
    // rowMode "array": one value per column, in table order.
    const now = new Date();
    sent.rows = [[ID, "u1", "https://youtu.be/a", "youtube", "bank", null, null, "pending", null, "{}", null, null, null, now, now]];
    const out = await createHumorEntry({
      userId: "u1",
      url: "https://youtu.be/a",
      platform: "youtube",
      source: "bank",
      title: null,
      note: null,
      trendMonth: null,
    });
    expect(sent.queries[0].text).toMatch(/^insert into "humor_entries" .* on conflict \("user_id","url"\) do nothing returning /);
    expect(out.entry).toMatchObject({ id: ID, url: "https://youtu.be/a", tags: [], status: "pending" });
  });

  it("update: tags and analysis are single parameters; updatedAt stamps only on change", async () => {
    await updateHumorEntry(ID, "u1", { tags: ["cat", "fail"], analysis: { why: "timing" } });
    const { text, values } = sent.queries[0];
    expect(text).toMatch(/^update "humor_entries" set "tags" = \$1, "analysis" = \$2, "updated_at" = case when /);
    expect(text).toContain('"humor_entries"."tags" is distinct from $3');
    expect(text).toContain('"humor_entries"."analysis" is distinct from $4');
    expect(text).toContain('then now() else "humor_entries"."updated_at" end');
    expect(text).toContain('where ("humor_entries"."id" = $5 and "humor_entries"."user_id" = $6)');
    expect(values).toEqual(['{"cat","fail"}', '{"why":"timing"}', '{"cat","fail"}', '{"why":"timing"}', ID, "u1"]);
  });

  it("update: status 'watched' without watchedAt stamps watched_at = now(), and that counts as a change", async () => {
    await updateHumorEntry(ID, "u1", { status: "watched" });
    const { text, values } = sent.queries[0];
    expect(text).toMatch(/^update "humor_entries" set "status" = \$1, "watched_at" = now\(\), "updated_at" = case when /);
    expect(text).not.toContain("then \"humor_entries\".\"watched_at\"");
    expect(text).toContain('"humor_entries"."watched_at" is distinct from now()');
    expect(values).toEqual(["watched", "watched", ID, "u1"]);
  });

  it("update: an explicit watchedAt is written as given, with no now() stamp", async () => {
    const when = new Date("2026-12-01T00:00:00.000Z");
    await updateHumorEntry(ID, "u1", { status: "watched", watchedAt: when });
    const { text } = sent.queries[0];
    expect(text).toMatch(/^update "humor_entries" set "status" = \$1, "watched_at" = \$2, "updated_at" = case when /);
    expect(text).not.toContain('"watched_at" = now()');
  });
});

describe("humor playlists repo SQL", () => {
  it("list: owner only, (created_at, id) desc, limit", async () => {
    await listHumorPlaylists("u1", 200);
    const { text, values } = sent.queries[0];
    expect(text).toMatch(/^select .* from "humor_playlists" where "humor_playlists"\."user_id" = \$1 /);
    expect(text).toMatch(/order by "humor_playlists"\."created_at" desc, "humor_playlists"\."id" desc limit \$2$/);
    expect(values).toEqual(["u1", 200]);
  });

  it("create: ON CONFLICT (user_id, url) DO NOTHING RETURNING, and the row maps back", async () => {
    // rowMode "array": one value per column, in table order.
    const now = new Date();
    sent.rows = [[ID, "u1", "https://youtube.com/playlist?list=PLx", "youtube", null, null, null, null, null, null, now, now]];
    const out = await createHumorPlaylist({
      userId: "u1",
      url: "https://youtube.com/playlist?list=PLx",
      platform: "youtube",
      title: null,
      note: null,
    });
    expect(sent.queries[0].text).toMatch(/^insert into "humor_playlists" .* on conflict \("user_id","url"\) do nothing returning /);
    expect(out.playlist).toMatchObject({
      id: ID,
      url: "https://youtube.com/playlist?list=PLx",
      lastSyncedAt: null,
      lastSyncStatus: null,
      itemCount: null,
    });
  });

  it("update: the sync report is written and updatedAt stamps only on change", async () => {
    const when = new Date("2026-12-13T08:00:00.000Z");
    await updateHumorPlaylist(ID, "u1", { lastSyncedAt: when, lastSyncStatus: "ok", itemCount: 42 });
    const { text, values } = sent.queries[0];
    expect(text).toMatch(
      /^update "humor_playlists" set "last_synced_at" = \$1, "last_sync_status" = \$2, "item_count" = \$3, "updated_at" = case when /,
    );
    expect(text).toContain('"humor_playlists"."last_synced_at" is distinct from $4');
    expect(text).toContain('"humor_playlists"."last_sync_status" is distinct from $5');
    expect(text).toContain('"humor_playlists"."item_count" is distinct from $6');
    expect(text).toContain('then now() else "humor_playlists"."updated_at" end');
    expect(text).toContain('where ("humor_playlists"."id" = $7 and "humor_playlists"."user_id" = $8)');
    expect(text).not.toContain('"url" =');
    expect(values).toEqual([when.toISOString(), "ok", 42, when.toISOString(), "ok", 42, ID, "u1"]);
  });

  it("delete: one statement on humor_playlists, owner-scoped (entries untouched)", async () => {
    await deleteHumorPlaylist(ID, "u1");
    expect(sent.queries).toHaveLength(1);
    const { text, values } = sent.queries[0];
    expect(text).toMatch(/^delete from "humor_playlists" where \("humor_playlists"\."id" = \$1 and "humor_playlists"\."user_id" = \$2\) returning /);
    expect(text).not.toContain("humor_entries");
    expect(values).toEqual([ID, "u1"]);
  });
});
