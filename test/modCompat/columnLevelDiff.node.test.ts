import { describe, expect, it, vi } from "vitest";

// `vanillaBaseline.ts` imports @mongodb-js/zstd (native), and the
// classifier under test imports vanillaBaseline transitively for the
// `lookupVanillaCellValue` helper. The Linux sandbox has no native
// binary; identity-passthrough is enough for our purposes here since
// we don't exercise the cache I/O path.
vi.mock("@mongodb-js/zstd", () => ({
  compress: vi.fn(async (buf: Buffer) => buf),
  decompress: vi.fn(async (buf: Buffer) => buf),
}));

// Mock the parser helpers so synthetic Packs don't need real binary data.
// `chunkSchemaIntoRows` / `resolveKeyValue` are wired to read pre-baked
// `__rows` / `__value` fields the test fixtures attach.
vi.mock("../../src/packFileSerializer", () => ({
  matchDBFileRegex: /^db\\(.*?)\\/,
  getDBVersionByTableName: vi.fn(
    (packFile: { name: string; __dbVersion?: unknown }, _dbName: string) => {
      return packFile.__dbVersion;
    }
  ),
  chunkSchemaIntoRows: vi.fn((schemaFields: unknown) => {
    const sf = schemaFields as { __rows?: unknown[][] }[] | undefined;
    if (!sf || sf.length === 0) return [];
    const first = sf[0];
    if (first && "__rows" in first) return first.__rows ?? [];
    return [];
  }),
  resolveKeyValue: vi.fn((_fieldType: unknown, fields: unknown) => {
    if (fields && typeof fields === "object" && "__value" in fields) {
      return (fields as { __value: string }).__value;
    }
    return "";
  }),
}));

import {
  classifyCellConflicts,
  findColumnLevelDiffs,
} from "../../src/modCompat/columnLevelDiff";
import { VanillaBaseline } from "../../src/modCompat/vanillaBaseline";
import {
  CellConflict,
  DBField,
  DBVersion,
  Pack,
  PackTableCollision,
  PackedFile,
  SchemaField,
} from "../../src/packFileTypes";

const emptyHeader = {
  header: Buffer.alloc(0),
  byteMask: 0,
  refFileCount: 0,
  pack_file_index_size: 0,
  pack_file_count: 0,
  header_buffer: Buffer.alloc(0),
};

const makeDbField = (overrides: Partial<DBField> & Pick<DBField, "name">): DBField => ({
  field_type: "StringU8",
  is_key: false,
  default_value: "",
  is_filename: false,
  is_reference: [],
  description: "",
  ca_order: 0,
  is_bitwise: 0,
  enum_values: {},
  ...overrides,
});

interface CellSpec {
  __value: string;
}

// Each row is positional by dbVersion.fields. Each cell carries a `fields`
// object the mocked resolveKeyValue stringifies via its `__value`.
const makeRow = (values: string[]): SchemaField[] =>
  values.map(
    (v) =>
      ({
        type: "StringU8",
        fields: { __value: v } as unknown as SchemaField["fields"],
      }) as SchemaField
  );

// Build a synthetic PackedFile that piggybacks the dbVersion onto the file
// itself; the mocked `getDBVersionByTableName` reads `packFile.__dbVersion`.
const makeDbPackedFile = (
  fileName: string,
  dbVersion: DBVersion,
  rows: SchemaField[][]
): PackedFile & { __dbVersion: DBVersion } =>
  ({
    name: fileName,
    file_size: 0,
    start_pos: 0,
    schemaFields: [{ __rows: rows }] as unknown as SchemaField[],
    __dbVersion: dbVersion,
  }) as unknown as PackedFile & { __dbVersion: DBVersion };

const makePack = (name: string, packedFiles: PackedFile[]): Pack => ({
  name,
  path: `/data/${name}`,
  packedFiles,
  packHeader: emptyHeader,
  lastChangedLocal: 0,
  size: 0,
  readTables: "all",
});

const makeCollision = (
  overrides: Partial<PackTableCollision> &
    Pick<PackTableCollision, "firstPackName" | "secondPackName">
): PackTableCollision => ({
  fileName: "db\\units_tables\\data__",
  secondFileName: "db\\units_tables\\data__",
  key: "key",
  value: "wh3_unit_foo",
  ...overrides,
});

const unitsVersion: DBVersion = {
  version: 1,
  fields: [
    makeDbField({ name: "key", is_key: true }),
    makeDbField({ name: "hit_points", field_type: "I32" }),
    makeDbField({ name: "armour", field_type: "I32" }),
  ],
};

describe("findColumnLevelDiffs", () => {
  it("returns [] when no collisions are supplied", () => {
    const pack = makePack("mod_a.pack", []);
    expect(findColumnLevelDiffs([pack], [])).toEqual([]);
  });

  it("returns [] when no packs are supplied", () => {
    const coll = makeCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
    });
    expect(findColumnLevelDiffs([], [coll])).toEqual([]);
  });

  it("emits a cell conflict for the diverging column only", () => {
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "60"]), // armour diverges, hit_points equal
    ]);
    const packA = makePack("mod_a.pack", [aFile]);
    const packB = makePack("mod_b.pack", [bFile]);

    const out = findColumnLevelDiffs(
      [packA, packB],
      [
        makeCollision({
          firstPackName: "mod_a.pack",
          secondPackName: "mod_b.pack",
          value: "wh3_unit_foo",
        }),
      ]
    );

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject<Partial<CellConflict>>({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      tableName: "units_tables",
      columnName: "armour",
      firstValue: "30",
      secondValue: "60",
      primaryKeyField: "key",
      primaryKeyValue: "wh3_unit_foo",
      classification: "no-baseline",
    });
  });

  it("emits one finding per diverging column", () => {
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "200", "60"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [
        makeCollision({
          firstPackName: "mod_a.pack",
          secondPackName: "mod_b.pack",
        }),
      ]
    );
    const cols = out.map((c) => c.columnName).sort();
    expect(cols).toEqual(["armour", "hit_points"]);
  });

  it("collapses both collision directions into one canonical pair", () => {
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "60"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [
        makeCollision({ firstPackName: "mod_a.pack", secondPackName: "mod_b.pack" }),
        makeCollision({
          firstPackName: "mod_b.pack",
          secondPackName: "mod_a.pack",
          fileName: "db\\units_tables\\data__",
          secondFileName: "db\\units_tables\\data__",
        }),
      ]
    );
    expect(out).toHaveLength(1);
    expect(out[0].firstPackName).toBe("mod_a.pack");
    expect(out[0].secondPackName).toBe("mod_b.pack");
  });

  it("emits nothing when every non-key column matches", () => {
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [makeCollision({ firstPackName: "mod_a.pack", secondPackName: "mod_b.pack" })]
    );
    expect(out).toEqual([]);
  });

  it("skips when the colliding row isn't found by PK in one pack", () => {
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_bar", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "200", "60"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [
        makeCollision({
          firstPackName: "mod_a.pack",
          secondPackName: "mod_b.pack",
          value: "wh3_unit_foo",
        }),
      ]
    );
    expect(out).toEqual([]);
  });

  it("matches columns by name, tolerating reordered schemas across versions", () => {
    const reorderedVersion: DBVersion = {
      version: 2,
      fields: [
        makeDbField({ name: "key", is_key: true }),
        makeDbField({ name: "armour", field_type: "I32" }),
        makeDbField({ name: "hit_points", field_type: "I32" }),
      ],
    };
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      // hit_points=100, armour=30
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", reorderedVersion, [
      // armour=60, hit_points=100
      makeRow(["wh3_unit_foo", "60", "100"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [makeCollision({ firstPackName: "mod_a.pack", secondPackName: "mod_b.pack" })]
    );
    // hit_points equal (100/100), only armour diverges.
    expect(out).toHaveLength(1);
    expect(out[0].columnName).toBe("armour");
    expect(out[0].firstValue).toBe("30");
    expect(out[0].secondValue).toBe("60");
  });

  it("skips columns whose field_type drifts across schema versions", () => {
    const driftVersion: DBVersion = {
      version: 2,
      fields: [
        makeDbField({ name: "key", is_key: true }),
        makeDbField({ name: "hit_points", field_type: "F32" }), // was I32
        makeDbField({ name: "armour", field_type: "I32" }),
      ],
    };
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", driftVersion, [
      makeRow(["wh3_unit_foo", "200", "60"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [makeCollision({ firstPackName: "mod_a.pack", secondPackName: "mod_b.pack" })]
    );
    // hit_points dropped due to type drift; only armour diverges.
    expect(out).toHaveLength(1);
    expect(out[0].columnName).toBe("armour");
  });

  it("skips entirely when the named pack file isn't present", () => {
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    // mod_b has no units_tables file at all.
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [])],
      [makeCollision({ firstPackName: "mod_a.pack", secondPackName: "mod_b.pack" })]
    );
    expect(out).toEqual([]);
  });

  it("skips entirely when the file path doesn't match the db regex", () => {
    const aFile = makeDbPackedFile("text/foo.txt", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
    ]);
    const bFile = makeDbPackedFile("text/foo.txt", unitsVersion, [
      makeRow(["wh3_unit_foo", "200", "60"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [
        makeCollision({
          firstPackName: "mod_a.pack",
          secondPackName: "mod_b.pack",
          fileName: "text/foo.txt",
          secondFileName: "text/foo.txt",
        }),
      ]
    );
    expect(out).toEqual([]);
  });

  it("groups multiple colliding PKs into one chunking pass", () => {
    const aFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "30"]),
      makeRow(["wh3_unit_bar", "150", "40"]),
    ]);
    const bFile = makeDbPackedFile("db\\units_tables\\data__", unitsVersion, [
      makeRow(["wh3_unit_foo", "100", "60"]),
      makeRow(["wh3_unit_bar", "150", "80"]),
    ]);
    const out = findColumnLevelDiffs(
      [makePack("mod_a.pack", [aFile]), makePack("mod_b.pack", [bFile])],
      [
        makeCollision({
          firstPackName: "mod_a.pack",
          secondPackName: "mod_b.pack",
          value: "wh3_unit_foo",
        }),
        makeCollision({
          firstPackName: "mod_a.pack",
          secondPackName: "mod_b.pack",
          value: "wh3_unit_bar",
        }),
      ]
    );
    expect(out).toHaveLength(2);
    expect(out.map((c) => c.primaryKeyValue).sort()).toEqual(["wh3_unit_bar", "wh3_unit_foo"]);
    expect(out.every((c) => c.columnName === "armour")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Phase 4c — vanilla-aware classifier
// ---------------------------------------------------------------------------

const makeBaseline = (
  vanillaCellValues: Record<string, Record<string, Record<string, string>>>
): VanillaBaseline => ({
  knownTableKeys: new Map(),
  vanillaCellValues,
});

const makeCellConflict = (overrides: Partial<CellConflict> = {}): CellConflict => ({
  firstPackName: "mod_a.pack",
  secondPackName: "mod_b.pack",
  tableName: "units_tables",
  fileName: "db\\units_tables\\data__",
  secondFileName: "db\\units_tables\\data__",
  primaryKeyField: "key",
  primaryKeyValue: "wh3_unit_foo",
  columnName: "hit_points",
  firstValue: "100",
  secondValue: "200",
  classification: "no-baseline",
  ...overrides,
});

describe("classifyCellConflicts", () => {
  it("returns [] for an empty input", () => {
    expect(classifyCellConflicts([], makeBaseline({}))).toEqual([]);
  });

  it("leaves classification as no-baseline when the baseline lacks the table", () => {
    const cells = [makeCellConflict({ firstValue: "100", secondValue: "200" })];
    const out = classifyCellConflicts(cells, makeBaseline({}));
    expect(out).toHaveLength(1);
    expect(out[0].classification).toBe("no-baseline");
    expect(out[0].vanillaValue).toBeUndefined();
  });

  it("leaves classification as no-baseline when the baseline lacks the row", () => {
    const cells = [makeCellConflict({ firstValue: "100", secondValue: "200" })];
    const out = classifyCellConflicts(
      cells,
      makeBaseline({ units_tables: { other_unit: { hit_points: "50" } } })
    );
    expect(out[0].classification).toBe("no-baseline");
    expect(out[0].vanillaValue).toBeUndefined();
  });

  it("leaves classification as no-baseline when the baseline lacks the column", () => {
    const cells = [makeCellConflict({ firstValue: "100", secondValue: "200" })];
    const out = classifyCellConflicts(
      cells,
      makeBaseline({ units_tables: { wh3_unit_foo: { armour: "30" } } })
    );
    expect(out[0].classification).toBe("no-baseline");
    expect(out[0].vanillaValue).toBeUndefined();
  });

  it("classifies first-equals-vanilla as one-keeps-vanilla", () => {
    const cells = [makeCellConflict({ firstValue: "100", secondValue: "200" })];
    const out = classifyCellConflicts(
      cells,
      makeBaseline({ units_tables: { wh3_unit_foo: { hit_points: "100" } } })
    );
    expect(out[0].classification).toBe("one-keeps-vanilla");
    expect(out[0].vanillaValue).toBe("100");
  });

  it("classifies second-equals-vanilla as one-keeps-vanilla (mirror)", () => {
    const cells = [makeCellConflict({ firstValue: "100", secondValue: "200" })];
    const out = classifyCellConflicts(
      cells,
      makeBaseline({ units_tables: { wh3_unit_foo: { hit_points: "200" } } })
    );
    expect(out[0].classification).toBe("one-keeps-vanilla");
    expect(out[0].vanillaValue).toBe("200");
  });

  it("classifies neither-equals-vanilla as both-diverge", () => {
    const cells = [makeCellConflict({ firstValue: "100", secondValue: "200" })];
    const out = classifyCellConflicts(
      cells,
      makeBaseline({ units_tables: { wh3_unit_foo: { hit_points: "75" } } })
    );
    expect(out[0].classification).toBe("both-diverge");
    expect(out[0].vanillaValue).toBe("75");
  });

  it("processes multiple conflicts independently", () => {
    const cells = [
      makeCellConflict({ columnName: "hit_points", firstValue: "100", secondValue: "200" }),
      makeCellConflict({ columnName: "armour", firstValue: "30", secondValue: "60" }),
      makeCellConflict({ columnName: "morale", firstValue: "10", secondValue: "20" }),
    ];
    const out = classifyCellConflicts(
      cells,
      makeBaseline({
        units_tables: {
          wh3_unit_foo: {
            hit_points: "100", // first matches → one-keeps-vanilla
            armour: "60", // second matches → one-keeps-vanilla
            // morale missing → no-baseline
          },
        },
      })
    );
    expect(out.map((c) => [c.columnName, c.classification])).toEqual([
      ["hit_points", "one-keeps-vanilla"],
      ["armour", "one-keeps-vanilla"],
      ["morale", "no-baseline"],
    ]);
  });

  it("does not mutate the input array", () => {
    const cells = [makeCellConflict({ classification: "no-baseline" })];
    const before = cells.map((c) => ({ ...c }));
    classifyCellConflicts(
      cells,
      makeBaseline({ units_tables: { wh3_unit_foo: { hit_points: "100" } } })
    );
    expect(cells).toEqual(before);
  });

  it("resets a stale classification to no-baseline when the baseline shrank", () => {
    // Hypothetical: a previous run's payload had vanillaValue but the
    // current baseline doesn't carry that table any more (e.g. because
    // a CA patch removed it). The classifier should not let the stale
    // classification leak through.
    const cells = [
      makeCellConflict({ classification: "both-diverge", vanillaValue: "stale" }),
    ];
    const out = classifyCellConflicts(cells, makeBaseline({}));
    expect(out[0].classification).toBe("no-baseline");
    expect(out[0].vanillaValue).toBeUndefined();
  });
});
