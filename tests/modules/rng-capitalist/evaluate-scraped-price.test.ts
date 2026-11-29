// SHAN-749: on the URL path of POST /api/rng/evaluate the price comes from the
// LLM, so it must meet the same rule zod applies to a manual price (finite,
// > 0, <= MONEY_MAX). A NaN price used to slip past the `<= 0` guard and 500
// on the integer threshold insert; Infinity or an over-cap price was written
// to the ledger. All three now get the needs_manual 400 and write nothing.
// Harness mirrors evaluate-error-sanitization.test.ts.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { __resetRateLimitBuckets } from "@/modules/shared/rate-limit";

const {
  mockClassifyProduct,
  mockScrapeProductUrl,
  mockSelect,
  mockInsert,
} = vi.hoisted(() => ({
  mockClassifyProduct: vi.fn(),
  mockScrapeProductUrl: vi.fn(),
  mockSelect: vi.fn(),
  mockInsert: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  db: {
    select: (...args: any[]) => mockSelect(...args),
    insert: (...args: any[]) => mockInsert(...args),
  },
}));

vi.mock("@/modules/shared/llm", () => ({
  generateText: vi.fn(),
}));

vi.mock("@/modules/rng-capitalist/classifier", () => ({
  classifyProduct: mockClassifyProduct,
}));

vi.mock("@/modules/rng-capitalist/scraper", () => ({
  scrapeProductUrl: mockScrapeProductUrl,
}));

vi.mock("@/modules/rng-capitalist/plaid", () => ({
  createLinkToken: vi.fn(),
  exchangePublicToken: vi.fn(),
  getCurrentBalance: vi.fn().mockResolvedValue(1000),
  getLastMonthSpend: vi.fn().mockResolvedValue(100),
  isPlaidConfigured: vi.fn().mockReturnValue(true),
}));

vi.mock("@/modules/auth/middleware", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/modules/auth/middleware")>()),
  requireAuth: async (c: any, next: any) => {
    const u = c.req.header("X-Test-User");
    if (!u) return c.json({ error: "auth" }, 401);
    c.set("userId", u);
    c.set("tokenScopes", null);
    c.set("tokenId", null);
    await next();
  },
  requireScope: () => async (_c: any, next: any) => { await next(); },
}));

import { rngRoutes } from "@/modules/rng-capitalist/routes";

const app = new Hono().route("/api/rng", rngRoutes);

const headers = { "Content-Type": "application/json", "X-Test-User": "u-author" };
const urlBody = JSON.stringify({
  url: "https://amazon.com/dp/B0CHX1W1XY",
  override_balance: 1000,
  override_last_month_spend: 100,
});

function classifiedWithPrice(price: number) {
  return { productName: "Nintendo Switch OLED", price, genericCategory: "gaming console", isEntertainment: true };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimitBuckets();
  mockScrapeProductUrl.mockResolvedValue({ html: "<html></html>", ogImage: null });
  mockSelect.mockReturnValue({ from: () => ({ where: () => Promise.resolve([]) }) });
  mockInsert.mockReturnValue({ values: () => ({ returning: () => Promise.resolve([{ id: "decision-1" }]) }) });
});

describe("SHAN-749: a scraped price must be finite, positive and under the cap", () => {
  it.each([
    ["NaN (a string reply like \"$349.99\")", Number("$349.99")],
    ["Infinity", Infinity],
    ["over the $1B cap", 1_000_000_001],
  ])("%s gets the needs_manual 400 and writes nothing", async (_label, price) => {
    mockClassifyProduct.mockResolvedValue(classifiedWithPrice(price));

    const res = await app.request("/api/rng/evaluate", { method: "POST", headers, body: urlBody });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.needs_manual).toBe(true);
    expect(json.error).toBe("Could not determine the product price from this page. Please enter the details manually.");
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("a price exactly at the cap still evaluates", async () => {
    mockClassifyProduct.mockResolvedValue(classifiedWithPrice(1_000_000_000));

    const res = await app.request("/api/rng/evaluate", { method: "POST", headers, body: urlBody });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.price).toBe(1_000_000_000);
    expect(json.result).toBe("too_expensive");
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });
});
