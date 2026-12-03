// tests/modules/practice/plans-repo.test.ts
// SHAN-752: the nested plan create runs inside one transaction behind a
// per-user advisory lock, and the repo writes it calls land on that
// transaction rather than on the pool.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockInsert, mockSelect, mockTransaction, mockUpdate, mockStamp } = vi.hoisted(() => ({
  mockInsert: vi.fn(),
  mockSelect: vi.fn(),
  mockTransaction: vi.fn(),
  mockUpdate: vi.fn(),
  mockStamp: vi.fn(() => "STAMP"),
}));

vi.mock("@/db/client", () => ({
  db: { insert: mockInsert, select: mockSelect, transaction: mockTransaction, update: mockUpdate },
}));
vi.mock("@/modules/shared/edit-stamp", () => ({ stampIfAnyChanged: mockStamp }));
vi.mock("@/db/schema", () => ({
  trainingPlans: { id: {}, userId: {}, slug: {} },
  trainingPlanDays: { id: {}, planId: {}, position: {} },
  trainingPlanBlocks: {
    id: {},
    dayId: {},
    position: {},
    title: { col: "title" },
    sets: { col: "sets" },
    notes: { col: "notes" },
    updatedAt: { col: "updatedAt" },
  },
  trainingPlanSteps: { id: {}, blockId: {}, position: {} },
  trainingPlanCompletions: {},
}));

import {
  createDay,
  replaceSteps,
  replaceStepsIfChanged,
  slugTaken,
  updateBlock,
  withPlanCreateLock,
} from "@/modules/practice/plans-repo";

function chain(rows: unknown[]) {
  const q: any = {
    values: vi.fn(() => q),
    from: vi.fn(() => q),
    where: vi.fn(() => q),
    limit: vi.fn(() => Promise.resolve(rows)),
    orderBy: vi.fn(() => Promise.resolve(rows)),
    set: vi.fn(() => q),
    returning: vi.fn(() => Promise.resolve(rows)),
  };
  return q;
}

function fakeTx() {
  return {
    execute: vi.fn(async () => undefined),
    insert: vi.fn(),
    select: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  };
}

beforeEach(() => vi.clearAllMocks());

describe("withPlanCreateLock (SHAN-752)", () => {
  it("takes a per-user advisory lock before running the callback, inside one transaction", async () => {
    const tx = fakeTx();
    const order: string[] = [];
    tx.execute.mockImplementation(async () => {
      order.push("lock");
    });
    mockTransaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));

    const out = await withPlanCreateLock("user-1", async (t) => {
      order.push("body");
      expect(t).toBe(tx);
      return "done";
    });

    expect(out).toBe("done");
    expect(order).toEqual(["lock", "body"]);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    const lockSql = (tx.execute.mock.calls[0] as unknown[])[0] as { queryChunks: unknown[] };
    const text = JSON.stringify(lockSql.queryChunks);
    expect(text).toContain("pg_advisory_xact_lock(hashtextextended(");
    // Slugs are unique per user, so two users never wait on each other.
    expect(text).toContain("training-plans:create:user-1");
  });

  it("lets a failure in the callback reject the transaction", async () => {
    const tx = fakeTx();
    mockTransaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
    await expect(
      withPlanCreateLock("user-1", async () => {
        throw new Error("insert failed");
      }),
    ).rejects.toThrow("insert failed");
  });
});

describe("repo writes take the executor they are given (SHAN-752)", () => {
  it("slugTaken and createDay run on the transaction, not the pool", async () => {
    const tx = fakeTx();
    tx.select.mockReturnValue(chain([]));
    tx.insert.mockReturnValue(chain([{ id: "day-1" }]));

    expect(await slugTaken("user-1", "windmill", tx as any)).toBe(false);
    const day = await createDay(
      { planId: "plan-1", position: 1, label: "Day 1", weekday: null, notes: null },
      tx as any,
    );

    expect(day).toEqual({ id: "day-1" });
    expect(tx.select).toHaveBeenCalledTimes(1);
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("replaceSteps nests in the given transaction instead of opening a new one on the pool", async () => {
    const tx = fakeTx();
    const inner = { delete: vi.fn(() => chain([])), insert: vi.fn(() => chain([{ id: "s1" }])) };
    tx.transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(inner));

    const steps = await replaceSteps("block-1", [{ text: "neck circles", reps: null, durationSeconds: null }], tx as any);

    expect(steps).toEqual([{ id: "s1" }]);
    expect(tx.transaction).toHaveBeenCalledTimes(1);
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

// SHAN-760: the block editor re-sends every field and the whole step list on
// Save. A Save that changes nothing must keep the stamps and the step rows.
describe("edits that change nothing (SHAN-760)", () => {
  it("updateBlock stamps through stampIfAnyChanged over only the patched columns", async () => {
    const q = chain([{ id: "block-1" }]);
    mockUpdate.mockReturnValue(q);

    await updateBlock("block-1", { title: "Warm-up", sets: 1, notes: undefined });

    expect(mockStamp).toHaveBeenCalledWith(
      [
        [{ col: "title" }, "Warm-up"],
        [{ col: "sets" }, 1],
      ],
      { col: "updatedAt" },
    );
    expect(q.set).toHaveBeenCalledWith(expect.objectContaining({ title: "Warm-up", updatedAt: "STAMP" }));
  });

  it("replaceStepsIfChanged leaves an identical list alone", async () => {
    const stored = [
      { id: "s1", blockId: "block-1", position: 1, text: "neck circles", reps: 10, durationSeconds: null },
      { id: "s2", blockId: "block-1", position: 2, text: "hollow rocks", reps: null, durationSeconds: 30 },
    ];
    const tx = fakeTx();
    tx.select.mockReturnValue(chain(stored));
    mockTransaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));

    const out = await replaceStepsIfChanged("block-1", [
      { text: "neck circles", reps: 10, durationSeconds: null },
      { text: "hollow rocks", reps: null, durationSeconds: 30 },
    ]);

    expect(out).toEqual({ steps: stored, changed: false });
    expect(tx.delete).not.toHaveBeenCalled();
    expect(tx.transaction).not.toHaveBeenCalled();
  });

  it("replaceStepsIfChanged rewrites the list when any step differs", async () => {
    const tx = fakeTx();
    tx.select.mockReturnValue(
      chain([{ id: "s1", blockId: "block-1", position: 1, text: "neck circles", reps: 10, durationSeconds: null }]),
    );
    const inner = { delete: vi.fn(() => chain([])), insert: vi.fn(() => chain([{ id: "s9" }])) };
    tx.transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(inner));
    mockTransaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));

    const out = await replaceStepsIfChanged("block-1", [
      { text: "neck circles", reps: 12, durationSeconds: null },
    ]);

    expect(out).toEqual({ steps: [{ id: "s9" }], changed: true });
    expect(inner.delete).toHaveBeenCalledTimes(1);
  });
});
