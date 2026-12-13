import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@/modules/shared/zod-validator";
import { requireAuth, requireScope } from "@/modules/auth/middleware";
import { createPATRateLimit } from "@/modules/shared/rate-limit";
import { trimmedRequired, uuidId } from "@/modules/shared/validators";
import {
  createWheelTemplate,
  deleteWheelTemplate,
  getWheelTemplate,
  listWheelTemplates,
  updateWheelTemplate,
  type WheelTemplateRow,
  type WheelWriteResult,
} from "./repo";

// Per-PAT 60s rolling write limit; JWT browser sessions bypass. Its own
// bucket so a wheel script cannot lock out the token's journal writes.
const wheelsWriteLimit = createPATRateLimit({ bucket: "wheels-write", limitPerMinute: 60 });

type Vars = { Variables: { userId: string | null; tokenScopes: string[] | null } };
export const wheelsRoutes = new Hono<Vars>();

export const WHEEL_NAME_MAX = 100;
export const WHEEL_ENTRY_MAX = 200;
export const WHEEL_ENTRIES_MAX = 100;

// Each entry trimmed to 1..200 chars; a blank entry is a 400, not a silently
// dropped slice. Repeats are kept: a repeated dish is a heavier slice.
const entriesSchema = z
  .array(trimmedRequired(WHEEL_ENTRY_MAX))
  .min(1, "A wheel needs at least one entry")
  .max(WHEEL_ENTRIES_MAX);

const idParam = z.object({ id: uuidId() });

export const wheelCreateBody = z.object({
  name: trimmedRequired(WHEEL_NAME_MAX),
  entries: entriesSchema,
});

export const wheelPatchBody = z
  .object({
    name: trimmedRequired(WHEEL_NAME_MAX).optional(),
    entries: entriesSchema.optional(),
  })
  .refine((b) => b.name !== undefined || b.entries !== undefined, {
    message: "At least one field is required",
  });

function iso(d: Date | string): string {
  return new Date(d).toISOString();
}

export function serializeWheelTemplate(row: WheelTemplateRow) {
  return {
    id: row.id,
    name: row.name,
    entries: row.entries ?? [],
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function clash(c: any, result: Extract<WheelWriteResult, { duplicateId: string }>) {
  return c.json({ error: "You already have a wheel with this name", id: result.duplicateId }, 409);
}

// Every route, reads included, needs entries:write on a PAT, like skincare and
// tea (SHAN-694): requireAuth alone would let any token read the wheels.
// Browser JWTs bypass scope checks as everywhere. Another user's id is a 404,
// the same as a missing one.

wheelsRoutes.get("/", requireAuth, requireScope("entries:write"), async (c) => {
  const userId = c.get("userId") as string;
  const rows = await listWheelTemplates(userId);
  return c.json({ templates: rows.map(serializeWheelTemplate) });
});

wheelsRoutes.get(
  "/:id",
  requireAuth,
  requireScope("entries:write"),
  zValidator("param", idParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const row = await getWheelTemplate(id, userId);
    if (!row) return c.json({ error: "Not found" }, 404);
    return c.json(serializeWheelTemplate(row));
  },
);

wheelsRoutes.post(
  "/",
  requireAuth,
  requireScope("entries:write"),
  wheelsWriteLimit,
  zValidator("json", wheelCreateBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { name, entries } = c.req.valid("json");
    const result = await createWheelTemplate({ userId, name, entries });
    if (result.duplicateId !== undefined) return clash(c, result);
    return c.json(serializeWheelTemplate(result.template), 201);
  },
);

wheelsRoutes.patch(
  "/:id",
  requireAuth,
  requireScope("entries:write"),
  wheelsWriteLimit,
  zValidator("param", idParam),
  zValidator("json", wheelPatchBody),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const result = await updateWheelTemplate(id, userId, c.req.valid("json"));
    if (!result) return c.json({ error: "Not found" }, 404);
    if (result.duplicateId !== undefined) return clash(c, result);
    return c.json(serializeWheelTemplate(result.template));
  },
);

wheelsRoutes.delete(
  "/:id",
  requireAuth,
  requireScope("entries:write"),
  wheelsWriteLimit,
  zValidator("param", idParam),
  async (c) => {
    const userId = c.get("userId") as string;
    const { id } = c.req.valid("param");
    const ok = await deleteWheelTemplate(id, userId);
    return ok ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  },
);
