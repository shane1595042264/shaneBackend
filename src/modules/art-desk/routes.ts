import { Hono } from "hono";

/**
 * GET /api/art-desk/heads: where the art desk's two branches stand on GitHub, for the Art Desk
 * element (shanejli.com/art-desk), which shows the founder's art library (the public repo
 * shane1595042264/mayorly-assets) on any computer.
 *
 * - `main`: finished work. Its desk.json describes every slot.
 * - `wip`: the branch desk-wip, one commit on top of main that the desk replaces as the founder
 *   draws; its desk.json lists the slots it carries drawings for (`wip`).
 *
 * The page reads desk.json and the art from raw.githubusercontent.com by commit (immutable per
 * sha), and asks here only which commits those are. It asks every few seconds, and GitHub's
 * unauthenticated API allows 60 requests an hour per IP, so this answers with GITHUB_TOKEN instead:
 * one GraphQL query, cached in memory for HEADS_TTL_MS, so GitHub sees at most one request per TTL
 * however many tabs poll. When GitHub fails, the last good answer is served marked `stale`; with no
 * answer yet, 502. A failure counts against the TTL too: for HEADS_TTL_MS after one, requests are
 * answered from memory without asking GitHub again, so an outage does not turn every poll into a
 * GitHub call that hangs until the timeout. Fully public: it only says what the public repo already
 * does.
 */
export const ART_DESK_REPO = { owner: "shane1595042264", name: "mayorly-assets" } as const;
export const HEADS_TTL_MS = 10_000;

export interface Head {
  sha: string;
  date: string;
  message: string;
}
export interface Heads {
  repo: string;
  main: Head | null;
  wip: Head | null;
  fetchedAt: string;
  stale?: boolean;
}

let cache: { at: number; body: Heads } | null = null;
let inflight: Promise<Heads> | null = null;
/** When the last attempt failed; null once GitHub answers again. */
let failedAt: number | null = null;

/** Tests only: forget the cached answer. */
export function __resetArtDeskCache() {
  cache = null;
  inflight = null;
  failedAt = null;
}

const QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    main: ref(qualifiedName: "refs/heads/main") { target { ... on Commit { oid committedDate messageHeadline } } }
    wip: ref(qualifiedName: "refs/heads/desk-wip") { target { ... on Commit { oid committedDate messageHeadline } } }
  }
}`;

type Ref = { target?: { oid?: string; committedDate?: string; messageHeadline?: string } } | null;

async function fetchHeads(): Promise<Heads> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "shanejli-art-desk",
    },
    body: JSON.stringify({ query: QUERY, variables: ART_DESK_REPO }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const json = (await res.json()) as {
    data?: { repository?: { main: Ref; wip: Ref } | null };
    errors?: Array<{ message?: string }>;
  };
  const repo = json.data?.repository;
  if (!repo) throw new Error(`GitHub: ${json.errors?.[0]?.message ?? "no repository"}`);
  const head = (r: Ref): Head | null =>
    r?.target?.oid
      ? { sha: r.target.oid, date: r.target.committedDate ?? "", message: r.target.messageHeadline ?? "" }
      : null;
  return {
    repo: `${ART_DESK_REPO.owner}/${ART_DESK_REPO.name}`,
    main: head(repo.main),
    wip: head(repo.wip),
    fetchedAt: new Date().toISOString(),
  };
}

export const artDeskRoutes = new Hono();

artDeskRoutes.get("/heads", async (c) => {
  const failed = () => {
    if (!cache) return c.json({ error: "Could not reach GitHub" }, 502);
    c.header("Cache-Control", "no-store");
    return c.json({ ...cache.body, stale: true });
  };
  if (!cache || Date.now() - cache.at > HEADS_TTL_MS) {
    // Just failed: wait out the TTL before asking GitHub again.
    if (failedAt !== null && Date.now() - failedAt <= HEADS_TTL_MS) return failed();
    // One request to GitHub at a time, whoever is asking.
    inflight ??= fetchHeads()
      .then((body) => {
        failedAt = null;
        return body;
      })
      .catch((e) => {
        failedAt = Date.now();
        throw e;
      })
      .finally(() => {
        inflight = null;
      });
    try {
      const body = await inflight;
      cache = { at: Date.now(), body };
    } catch (e) {
      console.error("art-desk heads:", e instanceof Error ? e.message : e);
      return failed();
    }
  }
  c.header("Cache-Control", "public, max-age=5");
  return c.json(cache.body);
});
