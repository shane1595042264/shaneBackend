import { expect, it, vi } from "vitest";
import { applyEdits } from "@/modules/jays-room/edits";

const edit = (from: string, to: string) => ({ old: from, new: to });

it("replaces every piece, in any order, and takes the new text as it is", () => {
  expect(applyEdits("one two three", [edit("three", "3"), edit("one", "$&$1")])).toEqual({ text: "$&$1 two 3" });
  expect(applyEdits("one two", [edit(" two", "")])).toEqual({ text: "one" });
});

it("counts in the text as it was, not in what another edit put there", () => {
  expect(applyEdits("a b", [edit("a", "b"), edit("b", "a")])).toEqual({ text: "b a" });
  expect(applyEdits("a b", [edit("a", "c"), edit("c", "d")])).toEqual({
    problem: { code: "old_text_count", edit: 1, found: 0 },
  });
});

it("refuses an old text that is there twice, its own overlap included", () => {
  for (const [text, old] of [["x-x", "x"], ["aaa", "aa"]]) {
    expect(applyEdits(text, [edit(old, "b")])).toEqual({ problem: { code: "old_text_count", edit: 0, found: 2 } });
  }
});

it("refuses edits that touch the same characters, and takes neighbours", () => {
  expect(applyEdits("abcd", [edit("bcd", "x"), edit("ab", "y")])).toEqual({ problem: { code: "edits_overlap", edit: 1 } });
  expect(applyEdits("abcd", [edit("ab", "x"), edit("ab", "y")])).toMatchObject({ problem: { code: "edits_overlap" } });
  expect(applyEdits("abcd", [edit("cd", "y"), edit("ab", "x")])).toEqual({ text: "xy" });
});

it("stops at the first overlap, before the edits after it", () => {
  expect(applyEdits("abcd", [edit("abc", "x"), edit("bc", "y"), edit("not in it", "z")])).toEqual({
    problem: { code: "edits_overlap", edit: 1 },
  });
});

it("finds what a plain count finds", () => {
  const words = ["a", "b"].flatMap((a) => ["a", "b", ""].flatMap((b) => ["a", "b", ""].map((c) => a + b + c)));
  for (let n = 0; n < 1024; n++) {
    const text = n.toString(2).replaceAll("0", "a").replaceAll("1", "b");
    for (const old of words) {
      const count = [...text].filter((_, i) => text.startsWith(old, i)).length;
      const got = applyEdits(text, [edit(old, "-")]);
      if (count === 1) expect(got).toEqual({ text: text.replace(old, "-") });
      else expect(got).toMatchObject({ problem: { found: count ? 2 : 0 } });
    }
  }
});

it("takes no longer for a text that nearly matches everywhere", () => {
  const text = "a".repeat(1024 * 1024);
  const started = performance.now();
  expect(applyEdits(text, [edit(`${"a".repeat(1000)}b${"a".repeat(999)}`, "x")])).toMatchObject({ problem: { found: 0 } });
  expect(performance.now() - started).toBeLessThan(1000);
});

it("gives up when the searches have gone on too long", () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 400));
  const edits = ["a", "b", "c", "d"].map((old) => edit(old, "x"));
  expect(applyEdits("abcd", edits)).toEqual({ problem: { code: "edits_too_slow" } });
  clock.mockRestore();
});
