// Every table is either somebody's or has a reason not to be, so a new one
// cannot sit outside the cap by accident.
import { it, expect, vi } from "vitest";
import { getTableColumns, getTableName, isTable } from "drizzle-orm";

vi.mock("@/db/client", () => ({ db: {} }));
import * as schema from "@/db/schema";
import { NOT_BY_ACCOUNT, WHOSE } from "@/modules/shared/stored-by-others";

const tables = Object.values(schema).filter((t) => isTable(t));

it("knows whose every table's rows are", () => {
  expect([...Object.keys(WHOSE), ...Object.keys(NOT_BY_ACCOUNT)].sort()).toEqual(tables.map(getTableName).sort());
});

it("names columns that exist", () => {
  for (const t of tables) {
    const column = WHOSE[getTableName(t)]?.match(/^t\.(\w+)$/)?.[1];
    if (column) expect(Object.values(getTableColumns(t)).map((c) => c.name)).toContain(column);
  }
});
