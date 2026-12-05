import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { artDeskRoutes, __resetArtDeskCache, HEADS_TTL_MS } from "@/modules/art-desk/routes";

const commit = (oid: string, msg: string) => ({
  target: { oid, committedDate: "2026-12-05T12:00:00Z", messageHeadline: msg },
});
const graphql = (main: unknown, wip: unknown) =>
  new Response(JSON.stringify({ data: { repository: { main, wip } } }), { status: 200 });

describe("GET /api/art-desk/heads", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    __resetArtDeskCache();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    process.env.GITHUB_TOKEN = "test-token";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("answers both branches from one GraphQL query with the token", async () => {
    fetchMock.mockResolvedValueOnce(graphql(commit("aaa", "Art desk: icon.coin done"), commit("bbb", "Art desk, in progress: pet.tomato.work")));
    const res = await artDeskRoutes.request("/heads");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.repo).toBe("shane1595042264/mayorly-assets");
    expect(body.main).toEqual({ sha: "aaa", date: "2026-12-05T12:00:00Z", message: "Art desk: icon.coin done" });
    expect(body.wip.sha).toBe("bbb");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.github.com/graphql");
    expect(init.headers.Authorization).toBe("Bearer test-token");
  });

  it("says wip is null when there is no desk-wip branch", async () => {
    fetchMock.mockResolvedValueOnce(graphql(commit("aaa", "x"), null));
    const body = await (await artDeskRoutes.request("/heads")).json();
    expect(body.wip).toBeNull();
  });

  it("asks GitHub once per TTL however often it is asked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockImplementation(async () => graphql(commit("aaa", "x"), null));
    await artDeskRoutes.request("/heads");
    await artDeskRoutes.request("/heads");
    await artDeskRoutes.request("/heads");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + HEADS_TTL_MS + 1);
    await artDeskRoutes.request("/heads");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("serves the last answer marked stale when GitHub fails, and 502 with none", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 503 }));
    const first = await artDeskRoutes.request("/heads");
    expect(first.status).toBe(502);
    expect((await first.json()).error).toBe("Could not reach GitHub");

    vi.setSystemTime(Date.now() + HEADS_TTL_MS + 1);
    fetchMock.mockResolvedValueOnce(graphql(commit("aaa", "x"), null));
    expect((await (await artDeskRoutes.request("/heads")).json()).main.sha).toBe("aaa");
    vi.setSystemTime(Date.now() + HEADS_TTL_MS + 1);
    fetchMock.mockRejectedValueOnce(new Error("socket hang up"));
    const stale = await artDeskRoutes.request("/heads");
    expect(stale.status).toBe(200);
    const body = await stale.json();
    expect(body.stale).toBe(true);
    expect(body.main.sha).toBe("aaa");
  });

  it("asks GitHub once per TTL while it is failing, serving stale in between", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockResolvedValueOnce(graphql(commit("aaa", "x"), null));
    await artDeskRoutes.request("/heads");
    vi.setSystemTime(Date.now() + HEADS_TTL_MS + 1);
    fetchMock.mockRejectedValue(new Error("socket hang up"));
    for (let i = 0; i < 3; i++) {
      const res = await artDeskRoutes.request("/heads");
      expect(res.status).toBe(200);
      expect((await res.json()).stale).toBe(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + HEADS_TTL_MS + 1);
    fetchMock.mockResolvedValueOnce(graphql(commit("ccc", "y"), null));
    const fresh = await (await artDeskRoutes.request("/heads")).json();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fresh.main.sha).toBe("ccc");
    expect(fresh.stale).toBeUndefined();
  });

  it("answers 502 from memory after a cold failure instead of asking again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchMock.mockRejectedValue(new Error("socket hang up"));
    expect((await artDeskRoutes.request("/heads")).status).toBe(502);
    expect((await artDeskRoutes.request("/heads")).status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + HEADS_TTL_MS + 1);
    await artDeskRoutes.request("/heads");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never leaks the token when GitHub refuses it", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: "Bad credentials" }] }), { status: 200 }));
    const res = await artDeskRoutes.request("/heads");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("test-token");
  });
});
