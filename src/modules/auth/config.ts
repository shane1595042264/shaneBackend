import { createHash } from "node:crypto";

// The fallback secret this file used to carry, as a hash. It is still in the
// public history of this repository, so a copy of it protects nothing.
const PUBLISHED_SECRET_SHA256 = "be120ac5ba085c5f3acc6709e3e2e8a77e919c931f9038b417014199f5266645";

// The app does not start without these. There is no fallback: this repository
// is public, so a default written here would let anyone sign a session, and a
// missing client id would accept a Google token issued to any other site.
function required(name: "JWT_SECRET" | "GOOGLE_CLIENT_ID"): string {
  const value = process.env[name];
  // Returned exactly as set: trimming it would change the signing key, sign
  // everyone out, and part ways with ai/crypto.ts, which reads it raw.
  if (value?.trim()) return value;
  // A throwaway value, new on every run, so tests need no settings.
  if (process.env.NODE_ENV === "test") return crypto.randomUUID();
  throw new Error(`${name} environment variable is required`);
}

const secret = required("JWT_SECRET");
if (createHash("sha256").update(secret.trim()).digest("hex") === PUBLISHED_SECRET_SHA256) {
  throw new Error("JWT_SECRET is the old public default; set a private one");
}

export const JWT_SECRET = new TextEncoder().encode(secret);
export const GOOGLE_CLIENT_ID = required("GOOGLE_CLIENT_ID");
