import type { Context } from "hono";

/** For a body that cannot be read. One that is over the limit is the limit's to answer. */
export function orNull(error: unknown): null {
  if (error instanceof Error && error.name === "BodyLimitError") throw error;
  return null;
}

/** The multipart form, or null when it is not one. */
export const readForm = (c: Context): Promise<FormData | null> => c.req.formData().catch(orNull);

export const UNREADABLE_FORM = { error: "The multipart form could not be read" };
