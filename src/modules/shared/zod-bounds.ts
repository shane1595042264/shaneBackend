import { z } from "zod";

// zod checks every item of a list that is already over its .max(), and runs
// the patterns and refinements behind a string that is already over its own.
// Here both stop at the limit, for every schema in the app: app.ts and
// zod-validator.ts import this file for its effect, so a new schema is covered
// by its .max() and nothing else.

/** Once a value has this many faults, the lists still to come are not checked. */
export const ENOUGH_ISSUES = 100;

type Parse = (this: any, input: z.ParseInput) => z.ParseReturnType<unknown>;

function replaceParse(type: { prototype: unknown }, make: (parse: Parse) => Parse) {
  const prototype = type.prototype as { _parse: Parse & { bounded?: true } };
  if (prototype._parse.bounded) return;
  prototype._parse = Object.assign(make(prototype._parse), { bounded: true as const });
}

replaceParse(z.ZodArray, (parse) => function (input) {
  if (!Array.isArray(input.data)) return parse.call(this, input);
  const ctx: z.ParseContext = this._getOrReturnCtx(input);
  if (ctx.common.issues.length >= ENOUGH_ISSUES) return z.INVALID;
  const { maxLength, exactLength } = this._def;
  const max = exactLength ?? maxLength;
  if (!max || input.data.length <= max.value) return parse.call(this, input);
  z.addIssueToContext(ctx, {
    code: z.ZodIssueCode.too_big,
    maximum: max.value,
    type: "array",
    inclusive: true,
    exact: max === exactLength,
    message: max.message,
  });
  return z.INVALID;
});

replaceParse(z.ZodString, (parse) => function (input) {
  if (typeof input.data !== "string") return parse.call(this, input);
  let value = input.data;
  // In the order the schema lists them: a .trim() counts only before the .max().
  for (const check of this._def.checks as z.ZodStringCheck[]) {
    if (check.kind === "trim") value = value.trim();
    else if (check.kind === "max" && value.length > check.value) {
      z.addIssueToContext(this._getOrReturnCtx(input), {
        code: z.ZodIssueCode.too_big,
        maximum: check.value,
        type: "string",
        inclusive: true,
        exact: false,
        message: check.message,
      });
      return z.INVALID;
    }
  }
  return parse.call(this, input);
});
