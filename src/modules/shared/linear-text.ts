// Text from a caller or a fetched page, handled in one pass. A pattern such as
// /x+$/ or /<[^>]*>/g starts again at every character of a run that does not
// end the way it wants, so its time grows with the square of the length.

/** The text without the run of `char` at its end. */
export function trimTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end--;
  return text.slice(0, end);
}
