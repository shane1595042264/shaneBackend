/**
 * The text of these bytes, or null when they are not UTF-8. c.req.json(),
 * c.req.text() and file.text() put replacement marks in such bytes instead,
 * which a route that stores what it was sent must not do.
 */
export function utf8(bytes: ArrayBuffer, ignoreBOM = false): string | null {
  try {
    return new TextDecoder("utf-8", { ignoreBOM, fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
