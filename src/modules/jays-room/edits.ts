export interface Edit {
  old: string;
  new: string;
}

/** `edit` is its place in the list, from 0; `found` is 0, or 2 for more than one. */
export type EditProblem =
  | { code: "old_text_count"; edit: number; found: 0 | 2 }
  | { code: "edits_overlap"; edit: number }
  | { code: "edits_too_slow" };

/** How long the searches may go on in all. Most take a few milliseconds for a full megabyte. */
const SEARCH_BUDGET_MS = 500;

/**
 * Where `find` starts in `text`: the first two places, overlapping ones too.
 *
 * Knuth-Morris-Pratt, one step per character whatever the two texts are.
 * indexOf gives no such promise.
 */
function places(text: string, find: string): number[] {
  // fallback[i]: how much of the start of `find` its first i + 1 characters end with.
  const fallback = new Uint32Array(find.length);
  for (let i = 1, n = 0; i < find.length; i++) {
    while (n > 0 && find.charCodeAt(i) !== find.charCodeAt(n)) n = fallback[n - 1];
    if (find.charCodeAt(i) === find.charCodeAt(n)) n++;
    fallback[i] = n;
  }
  const found: number[] = [];
  for (let i = 0, n = 0; i < text.length && found.length < 2; i++) {
    const code = text.charCodeAt(i);
    while (n > 0 && code !== find.charCodeAt(n)) n = fallback[n - 1];
    if (code === find.charCodeAt(n)) n++;
    if (n === find.length) {
      found.push(i + 1 - n);
      n = fallback[n - 1];
    }
  }
  return found;
}

/**
 * Applies every replacement to the text as it was given: an edit never sees
 * what another one put in, so their order does not matter.
 */
export function applyEdits(text: string, edits: Edit[]): { text: string } | { problem: EditProblem } {
  const deadline = performance.now() + SEARCH_BUDGET_MS;
  const spots: { start: number; end: number; edit: number }[] = [];
  for (const [edit, { old }] of edits.entries()) {
    if (performance.now() > deadline) return { problem: { code: "edits_too_slow" } };
    const found = places(text, old);
    if (found.length !== 1) return { problem: { code: "old_text_count", edit, found: found.length ? 2 : 0 } };
    const [start] = found;
    const end = start + old.length;
    if (spots.some((s) => start < s.end && s.start < end)) return { problem: { code: "edits_overlap", edit } };
    spots.push({ start, end, edit });
  }
  spots.sort((a, b) => a.start - b.start);

  let result = "";
  let at = 0;
  for (const { start, end, edit } of spots) {
    result += text.slice(at, start) + edits[edit].new;
    at = end;
  }
  return { text: result + text.slice(at) };
}
