import { Hono } from "hono";
import { expect, it } from "vitest";
import { addressLimit } from "@/modules/shared/address-limit";

it("counts per address, and forgets the oldest of very many", async () => {
  const limit = addressLimit(1, 60_000);
  const app = new Hono().get("/", (c) => c.body(null, limit.allow(c) ? 200 : 429));
  const from = async (ip: string) => (await app.request("/", { headers: { "X-Forwarded-For": ip } })).status;
  expect([await from("a"), await from("a"), await from("b")]).toEqual([200, 429, 200]);
  for (let i = 0; i < 10_000; i++) await from(`x${i}`);
  expect(await from("x9999")).toBe(429);
  expect(await from("a")).toBe(200);
});
