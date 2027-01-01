// The app must not start with a guessable login secret, whatever mode it runs in.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const load = () => import("@/modules/auth/config");

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("JWT_SECRET", "a-secret");
  vi.stubEnv("GOOGLE_CLIENT_ID", "a-client-id");
});
afterEach(() => vi.unstubAllEnvs());

describe("login settings", () => {
  for (const mode of ["production", "development", "", undefined]) {
    for (const name of ["JWT_SECRET", "GOOGLE_CLIENT_ID"]) {
      for (const value of [undefined, "", "  "]) {
        it(`refuses to start in mode ${mode} with ${name} = ${JSON.stringify(value)}`, async () => {
          vi.stubEnv("NODE_ENV", mode);
          vi.stubEnv(name, value);
          await expect(load()).rejects.toThrow(`${name} environment variable is required`);
        });
      }
    }
  }

  it("starts with both set", async () => {
    vi.stubEnv("NODE_ENV", undefined);
    const config = await load();
    expect(new TextDecoder().decode(config.JWT_SECRET)).toBe("a-secret");
    expect(config.GOOGLE_CLIENT_ID).toBe("a-client-id");
  });

  it("uses the secret exactly as set, so nobody is signed out", async () => {
    vi.stubEnv("NODE_ENV", undefined);
    vi.stubEnv("JWT_SECRET", " a-secret\n");
    expect(new TextDecoder().decode((await load()).JWT_SECRET)).toBe(" a-secret\n");
  });

  it("refuses the old default, which is public", async () => {
    vi.stubEnv("JWT_SECRET", ["dev", "secret", "change", "in", "production"].join("-"));
    await expect(load()).rejects.toThrow("old public default");
  });

  it("makes up a new secret for each test run", async () => {
    vi.stubEnv("JWT_SECRET", undefined);
    const a = new TextDecoder().decode((await load()).JWT_SECRET);
    vi.resetModules();
    expect(new TextDecoder().decode((await load()).JWT_SECRET)).not.toBe(a);
  });
});
