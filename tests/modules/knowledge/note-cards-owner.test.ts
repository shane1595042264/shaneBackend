// A reader's pinned note can become a public knowledge card. Only the site
// owner's may: anyone can sign in and pin a note.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { classifyNote, insert } = vi.hoisted(() => ({
  classifyNote: vi.fn(async () => ({
    word: "w", language: "en", category: "general", definition: "d", labels: [], source: null,
  })),
  insert: vi.fn(() => ({ values: () => ({ returning: async () => [{ id: "1" }] }) })),
}));
vi.mock("@/db/client", () => ({ db: { insert } }));
vi.mock("@/modules/ai/repo", () => ({ getSettings: async () => ({ notesToKnowledge: true }) }));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: async (id: string) => id === "owner" }));
vi.mock("@/modules/knowledge/bilibili", () => ({ postToBilibili: async () => {} }));
vi.mock("@/modules/knowledge/classifier", () => ({ classifyNote }));

import { queueNoteForKnowledge } from "@/modules/knowledge/ingest";

beforeEach(() => vi.clearAllMocks());
const note = { quote: "q", content: "c", app: "blog" as const };

describe("notes that become public cards", () => {
  it("drops a stranger's note", async () => {
    queueNoteForKnowledge({ ...note, userId: "stranger" });
    await new Promise((r) => setTimeout(r, 20));
    expect(classifyNote).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
  it("files the owner's", async () => {
    queueNoteForKnowledge({ ...note, userId: "owner" });
    await vi.waitFor(() => expect(insert).toHaveBeenCalledOnce());
  });
});
