import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockSelectFor, mockTransaction, mockSet, mockReturning, mockStamp } = vi.hoisted(() => ({
  mockStamp: vi.fn(() => ({ kind: "stamp" })),
  mockSelectFor: vi.fn(),
  mockTransaction: vi.fn(),
  mockSet: vi.fn(),
  mockReturning: vi.fn(),
}));

vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));

vi.mock("@/db/client", () => {
  // The delta write reads the row with .for("update") inside a transaction (SHAN-557).
  const select = () => ({ from: () => ({ where: () => ({ for: mockSelectFor }) }) });
  const update = () => ({
    set: (v: unknown) => {
      mockSet(v);
      return { where: () => ({ returning: mockReturning }) };
    },
  });
  return {
    db: {
      update,
      transaction: (fn: (tx: unknown) => unknown) => {
        mockTransaction();
        return fn({ select, update });
      },
    },
  };
});

import { applySectionItemDelta, updateSection } from "@/modules/trip-groups/notes-sections-repo";
import { tripGroupSections } from "@/db/schema";

const item = (id: string, done = false) => ({ id, text: id, done, addedBy: null });
const row = (items: unknown[]) => ({
  id: "s1", groupId: "g1", createdBy: "u1", title: "Bring", kind: "todo", items,
  createdAt: new Date(), updatedAt: new Date(),
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("applySectionItemDelta (SHAN-557)", () => {
  it("merges onto the row read under FOR UPDATE, so a teammate's check survives", async () => {
    mockSelectFor.mockResolvedValue([{ items: [item("passport", true)] }]);
    mockReturning.mockImplementation(async () => [row(mockSet.mock.calls[0][0].items)]);

    const section = await applySectionItemDelta("s1", { addItems: [item("charger")] });

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSelectFor).toHaveBeenCalledWith("update");
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({ items: [item("passport", true), item("charger")] }),
    );
    expect(mockSet.mock.calls[0][0]).not.toHaveProperty("title");
    expect(section).toMatchObject({ items: [item("passport", true), item("charger")] });
  });

  it("writes a title only when one was sent", async () => {
    mockSelectFor.mockResolvedValue([{ items: [] }]);
    mockReturning.mockResolvedValue([row([])]);
    await applySectionItemDelta("s1", { removeItemIds: ["x"] }, "Packing");
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ title: "Packing", items: [] }));
  });

  it("returns null without writing when the row is gone", async () => {
    mockSelectFor.mockResolvedValue([]);
    expect(await applySectionItemDelta("s1", { removeItemIds: ["x"] })).toBeNull();
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("returns too_many without writing when the merge passes 200 items", async () => {
    mockSelectFor.mockResolvedValue([{ items: Array.from({ length: 200 }, (_, i) => item(`i${i}`)) }]);
    expect(await applySectionItemDelta("s1", { addItems: [item("one-more")] })).toBe("too_many");
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("treats a null items column as an empty list", async () => {
    mockSelectFor.mockResolvedValue([{ items: null }]);
    mockReturning.mockResolvedValue([row([item("a")])]);
    await applySectionItemDelta("s1", { addItems: [item("a")] });
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ items: [item("a")] }));
  });
});

describe("a section update that changes nothing keeps updatedAt (SHAN-764)", () => {
  it("stamps when the merge moves an item", async () => {
    mockSelectFor.mockResolvedValue([{ title: "Bring", items: [item("passport")] }]);
    mockReturning.mockResolvedValue([row([item("passport", true)])]);
    await applySectionItemDelta("s1", { setItemsDone: [{ id: "passport", done: true }] });
    expect(mockSet.mock.calls[0][0].updatedAt).toBeInstanceOf(Date);
  });

  it("keeps the stamp when a teammate already ticked the item", async () => {
    mockSelectFor.mockResolvedValue([{ title: "Bring", items: [item("passport", true)] }]);
    mockReturning.mockResolvedValue([row([item("passport", true)])]);
    await applySectionItemDelta("s1", { setItemsDone: [{ id: "passport", done: true }] });
    expect(mockSet.mock.calls[0][0]).not.toHaveProperty("updatedAt");
  });

  it("keeps the stamp when the item was already removed or re-added", async () => {
    mockSelectFor.mockResolvedValue([{ title: "Bring", items: [item("a")] }]);
    mockReturning.mockResolvedValue([row([item("a")])]);
    await applySectionItemDelta("s1", { removeItemIds: ["gone"], addItems: [item("a")] });
    expect(mockSet.mock.calls[0][0]).not.toHaveProperty("updatedAt");
  });

  it("ignores jsonb key order and a stored item with no addedBy", async () => {
    mockSelectFor.mockResolvedValue([{ title: "Bring", items: [{ done: false, text: "a", id: "a" }] }]);
    mockReturning.mockResolvedValue([row([item("a")])]);
    await applySectionItemDelta("s1", { setItemsDone: [{ id: "a", done: false }] });
    expect(mockSet.mock.calls[0][0]).not.toHaveProperty("updatedAt");
  });

  it("stamps a title change and keeps the stamp for the same title", async () => {
    mockSelectFor.mockResolvedValue([{ title: "Bring", items: [] }]);
    mockReturning.mockResolvedValue([row([])]);
    await applySectionItemDelta("s1", { removeItemIds: ["x"] }, "Bring");
    await applySectionItemDelta("s1", { removeItemIds: ["x"] }, "Packing");
    expect(mockSet.mock.calls[0][0]).not.toHaveProperty("updatedAt");
    expect(mockSet.mock.calls[1][0].updatedAt).toBeInstanceOf(Date);
  });

  it("updateSection stamps through stampIfAnyChanged over the sent title and items", async () => {
    mockReturning.mockResolvedValue([row([item("a")])]);
    await updateSection("s1", { title: "Bring", items: [item("a")] });
    expect(mockSet.mock.calls[0][0].updatedAt).toEqual({ kind: "stamp" });
    const [changes, stampCol] = mockStamp.mock.calls[0] as unknown as [[unknown, unknown][], unknown];
    expect(stampCol).toBe(tripGroupSections.updatedAt);
    expect(changes.map(([col]) => col)).toEqual([tripGroupSections.title, tripGroupSections.items]);
    expect(changes[0][1]).toBe("Bring");
  });

  it("updateSection with neither field leaves the stamp to the helper's no-change branch", async () => {
    mockReturning.mockResolvedValue([row([])]);
    await updateSection("s1", {});
    expect(mockStamp).toHaveBeenCalledWith([], tripGroupSections.updatedAt);
  });
});
