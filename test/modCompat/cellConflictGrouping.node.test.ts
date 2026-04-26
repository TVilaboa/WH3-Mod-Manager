import { describe, expect, it } from "vitest";

import {
  countCellConflicts,
  filterGroupedCellConflictsByEnabledMods,
  groupCellConflictsByPackPair,
} from "../../src/modCompat/cellConflictGrouping";
import { CellConflict } from "../../src/packFileTypes";

const make = (overrides: Partial<CellConflict> = {}): CellConflict => ({
  firstPackName: "a.pack",
  secondPackName: "b.pack",
  tableName: "units_tables",
  fileName: "db\\units_tables\\data",
  secondFileName: "db\\units_tables\\data",
  primaryKeyField: "key",
  primaryKeyValue: "row1",
  columnName: "hp",
  firstValue: "100",
  secondValue: "200",
  classification: "no-baseline",
  ...overrides,
});

describe("groupCellConflictsByPackPair", () => {
  it("returns an empty object for an empty input", () => {
    expect(groupCellConflictsByPackPair([])).toEqual({});
  });

  it("buckets conflicts by firstPack → secondPack → tableName", () => {
    const c1 = make({ primaryKeyValue: "r1", columnName: "hp" });
    const c2 = make({ primaryKeyValue: "r1", columnName: "armor" });
    const c3 = make({ tableName: "battles_tables", primaryKeyValue: "r2" });
    const c4 = make({ secondPackName: "c.pack", primaryKeyValue: "r3" });
    const c5 = make({ firstPackName: "x.pack", secondPackName: "y.pack" });

    const grouped = groupCellConflictsByPackPair([c1, c2, c3, c4, c5]);

    // first dimension: two distinct firstPacks
    expect(Object.keys(grouped).sort()).toEqual(["a.pack", "x.pack"]);
    // second dimension: a.pack pairs with both b.pack and c.pack
    expect(Object.keys(grouped["a.pack"]).sort()).toEqual(["b.pack", "c.pack"]);
    // third dimension: a.pack ↔ b.pack covers both tables
    expect(Object.keys(grouped["a.pack"]["b.pack"]).sort()).toEqual([
      "battles_tables",
      "units_tables",
    ]);
    // leaf list: c1 and c2 share the units_tables bucket
    expect(grouped["a.pack"]["b.pack"]["units_tables"]).toEqual([c1, c2]);
    expect(grouped["a.pack"]["b.pack"]["battles_tables"]).toEqual([c3]);
    expect(grouped["a.pack"]["c.pack"]["units_tables"]).toEqual([c4]);
    expect(grouped["x.pack"]["y.pack"]["units_tables"]).toEqual([c5]);
  });

  it("preserves insertion order within each leaf list", () => {
    const c1 = make({ primaryKeyValue: "r1", columnName: "hp" });
    const c2 = make({ primaryKeyValue: "r1", columnName: "armor" });
    const c3 = make({ primaryKeyValue: "r1", columnName: "speed" });
    const grouped = groupCellConflictsByPackPair([c2, c3, c1]);
    expect(grouped["a.pack"]["b.pack"]["units_tables"]).toEqual([c2, c3, c1]);
  });
});

describe("countCellConflicts", () => {
  it("returns 0 for an empty grouped object", () => {
    expect(countCellConflicts({})).toBe(0);
  });

  it("totals the leaf lists across every level", () => {
    const grouped = groupCellConflictsByPackPair([
      make({ primaryKeyValue: "r1", columnName: "hp" }),
      make({ primaryKeyValue: "r1", columnName: "armor" }),
      make({ tableName: "battles_tables", primaryKeyValue: "r2" }),
      make({ secondPackName: "c.pack", primaryKeyValue: "r3" }),
    ]);
    expect(countCellConflicts(grouped)).toBe(4);
  });
});

describe("filterGroupedCellConflictsByEnabledMods", () => {
  const grouped = groupCellConflictsByPackPair([
    make({ firstPackName: "a.pack", secondPackName: "b.pack" }),
    make({ firstPackName: "a.pack", secondPackName: "c.pack", primaryKeyValue: "r2" }),
    make({ firstPackName: "x.pack", secondPackName: "y.pack" }),
  ]);

  it("keeps only branches whose endpoints are visible", () => {
    const visible = new Set(["a.pack", "b.pack"]);
    const filtered = filterGroupedCellConflictsByEnabledMods(grouped, (p) => visible.has(p));
    expect(Object.keys(filtered)).toEqual(["a.pack"]);
    expect(Object.keys(filtered["a.pack"])).toEqual(["b.pack"]);
  });

  it("drops the firstPack entirely when no secondPack survives", () => {
    const visible = new Set(["a.pack"]);
    const filtered = filterGroupedCellConflictsByEnabledMods(grouped, (p) => visible.has(p));
    expect(filtered).toEqual({});
  });

  it("returns an empty object when nothing matches", () => {
    const filtered = filterGroupedCellConflictsByEnabledMods(grouped, () => false);
    expect(filtered).toEqual({});
  });

  it("does not mutate the input", () => {
    const before = JSON.stringify(grouped);
    filterGroupedCellConflictsByEnabledMods(grouped, (p) => p === "a.pack" || p === "b.pack");
    expect(JSON.stringify(grouped)).toBe(before);
  });

  it("returns a fresh object — mutations to the result don't leak back", () => {
    const filtered = filterGroupedCellConflictsByEnabledMods(grouped, () => true);
    delete filtered["a.pack"];
    expect(Object.keys(grouped)).toContain("a.pack");
  });

  it("returns the full tree when every pack is visible", () => {
    const filtered = filterGroupedCellConflictsByEnabledMods(grouped, () => true);
    expect(countCellConflicts(filtered)).toBe(countCellConflicts(grouped));
  });
});
