import { expect } from "vitest";

const best = async (run: () => unknown) => {
  let ms = Infinity;
  for (let i = 0; i < 4; i++) {
    const start = performance.now();
    await run();
    ms = Math.min(ms, performance.now() - start);
  }
  return ms;
};

/**
 * Fails when the time of `run(size)` grows faster than the size. Eight times
 * the text takes eight times as long when it is read once and 64 times when
 * every character starts again; the line is drawn between, at 24. Times under
 * a few milliseconds are mostly noise, so they pass.
 */
export async function expectLinear(run: (size: number) => unknown, size = 8_000) {
  await run(200);
  const small = await best(() => run(size));
  const large = await best(() => run(size * 8));
  expect(large, `${size}: ${small.toFixed(1)} ms, ${size * 8}: ${large.toFixed(1)} ms`).toBeLessThan(Math.max(20, small * 24));
}
