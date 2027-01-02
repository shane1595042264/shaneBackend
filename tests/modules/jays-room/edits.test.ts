import { expect, it } from "vitest";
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
  expect(applyEdits("abcd", [edit("bcd", "x"), edit("ab", "y")])).toEqual({ problem: { code: "edits_overlap", edit: 0 } });
  expect(applyEdits("abcd", [edit("ab", "x"), edit("ab", "y")])).toMatchObject({ problem: { code: "edits_overlap" } });
  expect(applyEdits("abcd", [edit("cd", "y"), edit("ab", "x")])).toEqual({ text: "xy" });
});
