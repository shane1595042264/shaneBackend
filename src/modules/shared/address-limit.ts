import type { Context } from "hono";

// For the few routes that take a request from someone with no account. Counts
// live in memory, so a restart clears them.

const MAX_ADDRESSES = 10_000;

function clientAddress(c: Context): string {
  return (c.req.header("X-Forwarded-For") ?? "").split(",")[0].trim() || c.req.header("X-Real-IP") || "unknown";
}

/** `allow(c)` counts the request and says whether its address is within `limit` per window. */
export function addressLimit(limit: number, windowMs: number) {
  const hits = new Map<string, { count: number; windowStart: number }>();
  return {
    allow(c: Context): boolean {
      const address = clientAddress(c).slice(0, 100);
      const now = Date.now();
      const hit = hits.get(address);
      if (hit && now - hit.windowStart < windowMs) {
        if (hit.count >= limit) return false;
        hit.count += 1;
        return true;
      }
      // Oldest first: an address goes back to the end when its window restarts.
      hits.delete(address);
      if (hits.size >= MAX_ADDRESSES) hits.delete(hits.keys().next().value!);
      hits.set(address, { count: 1, windowStart: now });
      return true;
    },
    reset: () => hits.clear(),
  };
}
