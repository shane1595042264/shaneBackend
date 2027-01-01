import { Configuration, PlaidApi, PlaidEnvironments, Products, CountryCode } from "plaid";
import { db } from "@/db/client";
import { rngPlaidTokens, rngMonthlySpend } from "@/db/schema";
import { desc, eq, and } from "drizzle-orm";
import { chargePaidCall, withPayer } from "@/modules/shared/paid-budget";

const config = new Configuration({
  basePath: PlaidEnvironments[process.env.PLAID_ENV || "sandbox"],
  baseOptions: {
    headers: {
      "PLAID-CLIENT-ID": process.env.PLAID_CLIENT_ID || "",
      "PLAID-SECRET": process.env.PLAID_SECRET || "",
    },
  },
});

const plaidClient = new PlaidApi(config);

export async function createLinkToken(userId: string): Promise<string> {
  const response = await plaidClient.linkTokenCreate({
    user: { client_user_id: userId },
    client_name: "RNG Capitalist",
    products: [Products.Transactions],
    country_codes: [CountryCode.Us],
    language: "en",
  });
  return response.data.link_token;
}

export async function exchangePublicToken(publicToken: string, userId: string): Promise<void> {
  const response = await plaidClient.itemPublicTokenExchange({ public_token: publicToken });
  await db.insert(rngPlaidTokens).values({
    userId,
    accessToken: response.data.access_token,
    itemId: response.data.item_id,
  });
}

async function getAccessToken(userId: string): Promise<string | null> {
  const result = await db.select({ accessToken: rngPlaidTokens.accessToken }).from(rngPlaidTokens).where(eq(rngPlaidTokens.userId, userId)).orderBy(desc(rngPlaidTokens.createdAt)).limit(1);
  return result[0]?.accessToken || null;
}

export async function getCurrentBalance(userId: string): Promise<number | null> {
  const accessToken = await getAccessToken(userId);
  if (!accessToken) return null;
  await withPayer(userId, () => chargePaidCall("plaid"));
  const response = await plaidClient.accountsBalanceGet({ access_token: accessToken });
  const account = response.data.accounts.find((a) => a.type === "depository") || response.data.accounts[0];
  return account?.balances.current ?? null;
}

export async function getLastMonthSpend(userId: string): Promise<number | null> {
  const now = new Date();
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const yearMonth = `${lastMonth.getFullYear()}-${String(lastMonth.getMonth() + 1).padStart(2, "0")}`;
  const cached = await db.select({ totalSpend: rngMonthlySpend.totalSpend }).from(rngMonthlySpend).where(and(eq(rngMonthlySpend.userId, userId), eq(rngMonthlySpend.yearMonth, yearMonth))).limit(1);
  if (cached[0]) return Number(cached[0].totalSpend);
  return await fetchAndCacheMonthlySpend(yearMonth, userId);
}

export async function fetchAndCacheMonthlySpend(yearMonth: string, userId: string): Promise<number | null> {
  const accessToken = await getAccessToken(userId);
  if (!accessToken) return null;
  const [year, month] = yearMonth.split("-").map(Number);
  const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
  const endOfMonth = new Date(year, month, 0);
  const endDate = `${year}-${String(month).padStart(2, "0")}-${String(endOfMonth.getDate()).padStart(2, "0")}`;
  // By account, not by request: the monthly cron has no one signed in.
  await withPayer(userId, () => chargePaidCall("plaid"));
  const response = await plaidClient.transactionsGet({ access_token: accessToken, start_date: startDate, end_date: endDate, options: { count: 500 } });
  const totalSpend = response.data.transactions.filter((t) => t.amount > 0).reduce((sum, t) => sum + t.amount, 0);
  await db.insert(rngMonthlySpend).values({ userId, yearMonth, totalSpend: String(totalSpend.toFixed(2)) }).onConflictDoNothing({ target: [rngMonthlySpend.userId, rngMonthlySpend.yearMonth] });
  return totalSpend;
}

export function isPlaidConfigured(): boolean {
  return !!(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET);
}
