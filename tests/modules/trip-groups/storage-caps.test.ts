// How much accounts other than the owner's may have in trip groups.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/db/client", () => ({ db: { execute } }));
vi.mock("@/modules/courses/repo", () => ({ isSiteOwner: async (id: string) => id === "owner" }));

import {
  createWithinCap,
  MAX_GROUPS_PER_ACCOUNT,
  MAX_PHOTOS_PER_ACCOUNT,
  uploadWithinCap,
} from "@/modules/trip-groups/storage-caps";

let n = 0;
beforeEach(() => {
  n = 0;
  execute.mockReset().mockImplementation(async () => ({ rows: [{ n }] }));
});

describe("caps on what an account keeps", () => {
  it("stops a burst of new groups at the limit", async () => {
    const save = async () => void n++;
    const made = await Promise.allSettled(Array.from({ length: 15 }, () => createWithinCap("ava", save)));
    expect(made.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_GROUPS_PER_ACCOUNT);
  });

  it("stops a burst of photos at the limit", async () => {
    const save = async () => void n++;
    const made = await Promise.allSettled(Array.from({ length: 30 }, () => uploadWithinCap("ava", save)));
    expect(made.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_PHOTOS_PER_ACCOUNT);
  });

  it("does not hold the owner to any of it", async () => {
    n = 1000;
    await expect(createWithinCap("owner", async () => 1)).resolves.toBe(1);
    await expect(uploadWithinCap("owner", async () => 1)).resolves.toBe(1);
  });
});
