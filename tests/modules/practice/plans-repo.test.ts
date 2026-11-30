// tests/modules/practice/plans-repo.test.ts
// SHAN-752: the nested plan create runs inside one transaction behind a
// per-user advisory lock, and the repo writes it calls land on that
// transaction rather than on the pool.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockInsert, mockSelect, mockTransaction } = vi.hoisted(() => ({
  mockInsert: vi.fn(),
  mockSelect: vi.fn(),
  mockTransaction: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: { insert: mockInsert, select: mockSelect, transaction: mockTransaction },
}));
vi.mock("@/db/schema", () => ({
  trainingPlans: { id: {}, userId: {}, slug: {} },
  trainingPlanDays: { id: {}, planId: {}, position: {} },
  trainingPlanBlocks: { id: {}, dayId: {}, position: {} },
  trainingPlanSteps: { id: {}, blockId: {}, position: {} },
  trainingPlanCompletions: {},
}));

import { createDay, replaceSteps, slugTaken, withPlanCreateLock } from "@/modules/practice/plans-repo";

function chain(rows: unknown[]) {
  const q: any = {
    values: vi.fn(() => q),
    from: vi.fn(() => q),
    where: vi.fn(() => q),
    limit: vi.fn(() => Promise.resolve(rows)),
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
