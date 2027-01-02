export interface Edit {
  old: string;
  new: string;
}

/** `edit` is its place in the list, from 0; `found` is 0, or 2 for more than one. */
export type EditProblem =
  | { code: "old_text_count"; edit: number; found: 0 | 2 }
  | { code: "edits_overlap"; edit: number };

/**
 * Applies every replacement to the text as it was given: an edit never sees
 * what another one put in, so their order does not matter.
 */
export function applyEdits(text: string, edits: Edit[]): { text: string } | { problem: EditProblem } {
  const spots: { start: number; end: number; edit: number }[] = [];
  for (const [edit, { old }] of edits.entries()) {
    const start = text.indexOf(old);
    if (start === -1) return { problem: { code: "old_text_count", edit, found: 0 } };
    // From the next character, so that "aa" is in "aaa" twice.
    if (text.indexOf(old, start + 1) !== -1) return { problem: { code: "old_text_count", edit, found: 2 } };
    spots.push({ start, end: start + old.length, edit });
  }
  spots.sort((a, b) => a.start - b.start);

  let result = "";
  let at = 0;
  for (const { start, end, edit } of spots) {
    if (start < at) return { problem: { code: "edits_overlap", edit } };
    result += text.slice(at, start) + edits[edit].new;
    at = end;
  }
  return { text: result + text.slice(at) };
}
