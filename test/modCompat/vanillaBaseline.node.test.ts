import * as fs from "fs";
import { mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import * as nodePath from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock zstd to an identity passthrough: the Linux sandbox has no native
// binary. We're testing our own I/O flow, not the compression library.
vi.mock("@mongodb-js/zstd", () => ({
  compress: vi.fn(async (buf: Buffer) => buf),
  decompress: vi.fn(async (buf: Buffer) => buf),
}));

// Mock the parser helpers so we can feed synthetic Packs without having to
// construct valid binary schema data. Per-packFile `__dbVersion` overrides
// let v2 tests express multi-column schemas while v1 tests keep the old
// single-key-field default.
vi.mock("../../src/packFileSerializer", () => ({
  getDBVersionByTableName: vi.fn((packFile: { __dbVersion?: unknown }, dbName: string) => {
    if (packFile && packFile.__dbVersion) return packFile.__dbVersion;
    return {
      version: 1,
      fields: [{ name: "key", field_type: "StringU8", is_key: true }],
      __dbName: dbName,
    };
  }),
  chunkSchemaIntoRows: vi.fn((schemaFields: Array<{ __rows?: unknown[][] }>) => {
    const first = schemaFields[0];
    if (!first || !("__rows" in first)) return [];
    return first.__rows ?? [];
  }),
  resolveKeyValue: vi.fn((_fieldType: unknown, fields: unknown) => {
    if (fields && typeof fields === "object" && "__value" in fields) {
      return (fields as { __value: string }).__value;
    }
    return "";
  }),
}));

vi.mock("../../src/utility/packFileHelpers", () => ({
  getDBName: vi.fn((packFile: { name: string }) => {
    // Expect synthetic names like "db\\units_tables\\data__"
    const match = packFile.name.match(/db[\\/]([^\\/]+)[\\/]/);
    return match ? match[1] : undefined;
  }),
}));

vi.mock("../../src/schema", () => ({
  gameToReferences: {
    wh3: {
      units_tables: ["key"],
      buildings_tables: ["key"],
    },
  },
}));

import {
  VANILLA_BASELINE_CACHE_FILE,
  VANILLA_BASELINE_CACHE_VERSION,
  VanillaBaselinePayload,
  extractVanillaBaselinePayload,
  getOrBuildVanillaBaseline,
  loadCachedBaseline,
  lookupVanillaCellValue,
  materializeBaseline,
  saveCachedBaseline,
  signaturesMatch,
  vanillaPackSignatureFromStat,
} from "../../src/modCompat/vanillaBaseline";
import { Pack, PackedFile } from "../../src/packFileTypes";

const emptyHeader = {
  header: Buffer.alloc(0),
  byteMask: 0,
  refFileCount: 0,
  pack_file_index_size: 0,
  pack_file_count: 0,
  header_buffer: Buffer.alloc(0),
};

// Build a synthetic PackedFile that routes through the mocked parser helpers.
// Each "cell" in a chunked row must have a `.fields` prop because the real
// extractor passes `chunkedRows[r][j].fields` into resolveKeyValue.
const makeDbPackedFile = (tableName: string, keyValues: string[]): PackedFile => {
  const rows = keyValues.map((v) => [{ fields: { __value: v } }]);
  return {
    name: `db\\${tableName}\\data__`,
    file_size: 0,
    start_pos: 0,
    schemaFields: [{ __rows: rows }] as unknown as PackedFile["schemaFields"],
  };
};

const makeVanillaPack = (name: string, packedFiles: PackedFile[]): Pack => ({
  name,
  path: `/data/${name}`,
  packedFiles,
  packHeader: emptyHeader,
  lastChangedLocal: 0,
  size: 0,
  readTables: "all",
});

describe("vanillaPackSignatureFromStat", () => {
  it("extracts size and mtimeMs from a stat-like object", () => {
    const sig = vanillaPackSignatureFromStat("/data/foo.pack", { size: 123, mtimeMs: 456 });
    expect(sig).toEqual({ path: "/data/foo.pack", size: 123, mtimeMs: 456 });
  });
});

describe("signaturesMatch", () => {
  it("returns true when signatures are equal regardless of order", () => {
    const a = [
      { path: "/data/b.pack", size: 2, mtimeMs: 20 },
      { path: "/data/a.pack", size: 1, mtimeMs: 10 },
    ];
    const b = [
      { path: "/data/a.pack", size: 1, mtimeMs: 10 },
      { path: "/data/b.pack", size: 2, mtimeMs: 20 },
    ];
    expect(signaturesMatch(a, b)).toBe(true);
  });

  it("returns false when a pack size drifts", () => {
    const a = [{ path: "/data/a.pack", size: 1, mtimeMs: 10 }];
    const b = [{ path: "/data/a.pack", size: 2, mtimeMs: 10 }];
    expect(signaturesMatch(a, b)).toBe(false);
  });

  it("returns false when an mtime drifts", () => {
    const a = [{ path: "/data/a.pack", size: 1, mtimeMs: 10 }];
    const b = [{ path: "/data/a.pack", size: 1, mtimeMs: 11 }];
    expect(signaturesMatch(a, b)).toBe(false);
  });

  it("returns false when pack lists differ in length", () => {
    expect(
      signaturesMatch([{ path: "/a", size: 1, mtimeMs: 1 }], [
        { path: "/a", size: 1, mtimeMs: 1 },
        { path: "/b", size: 2, mtimeMs: 2 },
      ])
    ).toBe(false);
  });
});

describe("extractVanillaBaselinePayload", () => {
  it("collects sorted key values across vanilla packs, deduping across packs", () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        makeDbPackedFile("units_tables", ["zeta", "alpha", "beta"]),
      ]),
      makeVanillaPack("data_dlc01.pack", [
        makeDbPackedFile("units_tables", ["alpha", "gamma"]), // overlap "alpha"
        makeDbPackedFile("buildings_tables", ["b1"]),
      ]),
    ];

    const payload = extractVanillaBaselinePayload(packs, "wh3", [
      { path: "/data/data__.pack", size: 100, mtimeMs: 1 },
      { path: "/data/data_dlc01.pack", size: 200, mtimeMs: 2 },
    ]);

    expect(payload.version).toBe(VANILLA_BASELINE_CACHE_VERSION);
    expect(payload.game).toBe("wh3");
    expect(payload.knownTableKeys).toEqual({
      units_tables: ["alpha", "beta", "gamma", "zeta"],
      buildings_tables: ["b1"],
    });
    // Default mock has only a single is_key field → no non-key columns →
    // v2 cell-value extraction yields nothing for these fixtures.
    expect(payload.vanillaCellValues).toEqual({});
    // Signatures come back sorted by path
    expect(payload.vanillaPackSignatures.map((s) => s.path)).toEqual([
      "/data/data__.pack",
      "/data/data_dlc01.pack",
    ]);
  });

  it("skips tables that are not in gameToReferences", () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [makeDbPackedFile("irrelevant_tables", ["x", "y"])]),
    ];
    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.knownTableKeys).toEqual({});
  });

  it("skips packed files with no schemaFields", () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        { name: "db\\units_tables\\data__", file_size: 0, start_pos: 0 },
      ]),
    ];
    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.knownTableKeys).toEqual({});
  });

  it("calls onProgress once per pack plus a final completion tick", () => {
    const packs: Pack[] = [
      makeVanillaPack("a.pack", [makeDbPackedFile("units_tables", ["a"])]),
      makeVanillaPack("b.pack", [makeDbPackedFile("units_tables", ["b"])]),
    ];
    const calls: Array<[number, number, string]> = [];
    extractVanillaBaselinePayload(packs, "wh3", [], (current, total, packName) => {
      calls.push([current, total, packName]);
    });
    expect(calls).toEqual([
      [0, 2, "a.pack"],
      [1, 2, "b.pack"],
      [2, 2, ""],
    ]);
  });
});

describe("materializeBaseline", () => {
  it("converts the serialized payload into Maps and Sets", () => {
    const payload: VanillaBaselinePayload = {
      version: VANILLA_BASELINE_CACHE_VERSION,
      game: "wh3",
      vanillaPackSignatures: [],
      knownTableKeys: {
        units_tables: ["alpha", "beta"],
      },
      vanillaCellValues: {},
    };
    const baseline = materializeBaseline(payload);
    expect(baseline.knownTableKeys.get("units_tables")?.has("alpha")).toBe(true);
    expect(baseline.knownTableKeys.get("units_tables")?.has("gamma")).toBe(false);
    expect(baseline.knownTableKeys.has("buildings_tables")).toBe(false);
    expect(baseline.vanillaCellValues).toEqual({});
  });

  it("passes vanillaCellValues through by reference (no Map conversion)", () => {
    const cellValues = {
      units_tables: { wh3_unit_foo: { hit_points: "100", armour: "30" } },
    };
    const payload: VanillaBaselinePayload = {
      version: VANILLA_BASELINE_CACHE_VERSION,
      game: "wh3",
      vanillaPackSignatures: [],
      knownTableKeys: {},
      vanillaCellValues: cellValues,
    };
    const baseline = materializeBaseline(payload);
    expect(baseline.vanillaCellValues).toBe(cellValues);
  });

  it("tolerates a payload missing vanillaCellValues (forward-compat guard)", () => {
    // Some hypothetical in-memory v1→v2 transition path could produce a
    // payload without the new field; the materializer should still hand
    // back a usable shape rather than crashing on the consumer side.
    const payload = {
      version: VANILLA_BASELINE_CACHE_VERSION,
      game: "wh3",
      vanillaPackSignatures: [],
      knownTableKeys: {},
    } as unknown as VanillaBaselinePayload;
    const baseline = materializeBaseline(payload);
    expect(baseline.vanillaCellValues).toEqual({});
  });
});

describe("loadCachedBaseline / saveCachedBaseline", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(nodePath.join(tmpdir(), "wh3mm-baseline-"));
  });

  afterEach(async () => {
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  const buildPayload = (
    signatures: Array<{ path: string; size: number; mtimeMs: number }>
  ): VanillaBaselinePayload => ({
    version: VANILLA_BASELINE_CACHE_VERSION,
    game: "wh3",
    vanillaPackSignatures: signatures,
    knownTableKeys: { units_tables: ["alpha"] },
    vanillaCellValues: {},
  });

  it("round-trips a payload through save → load", async () => {
    const sigs = [{ path: "/data/a.pack", size: 100, mtimeMs: 1 }];
    const payload = buildPayload(sigs);

    await saveCachedBaseline({ userDataPath: tempDir, payload });
    const loaded = await loadCachedBaseline({
      userDataPath: tempDir,
      game: "wh3",
      currentVanillaSignatures: sigs,
    });

    expect(loaded).toEqual(payload);
  });

  it("returns null when the cache file is missing", async () => {
    const loaded = await loadCachedBaseline({
      userDataPath: tempDir,
      game: "wh3",
      currentVanillaSignatures: [],
    });
    expect(loaded).toBeNull();
  });

  it("returns null when the game does not match", async () => {
    const sigs = [{ path: "/data/a.pack", size: 100, mtimeMs: 1 }];
    await saveCachedBaseline({ userDataPath: tempDir, payload: buildPayload(sigs) });
    const loaded = await loadCachedBaseline({
      userDataPath: tempDir,
      game: "wh2",
      currentVanillaSignatures: sigs,
    });
    expect(loaded).toBeNull();
  });

  it("returns null when a vanilla pack signature drifted", async () => {
    const sigsOld = [{ path: "/data/a.pack", size: 100, mtimeMs: 1 }];
    await saveCachedBaseline({ userDataPath: tempDir, payload: buildPayload(sigsOld) });
    const sigsNew = [{ path: "/data/a.pack", size: 101, mtimeMs: 1 }]; // size changed
    const loaded = await loadCachedBaseline({
      userDataPath: tempDir,
      game: "wh3",
      currentVanillaSignatures: sigsNew,
    });
    expect(loaded).toBeNull();
  });

  it("returns null on a payload with a mismatched version", async () => {
    const sigs = [{ path: "/data/a.pack", size: 100, mtimeMs: 1 }];
    const stalePayload: VanillaBaselinePayload = {
      ...buildPayload(sigs),
      version: 999,
    };
    const cacheFilePath = nodePath.join(tempDir, VANILLA_BASELINE_CACHE_FILE);
    await fs.promises.writeFile(cacheFilePath, Buffer.from(JSON.stringify(stalePayload), "utf8"));
    const loaded = await loadCachedBaseline({
      userDataPath: tempDir,
      game: "wh3",
      currentVanillaSignatures: sigs,
    });
    expect(loaded).toBeNull();
  });

  it("does not throw when the cache file is corrupt", async () => {
    const cacheFilePath = nodePath.join(tempDir, VANILLA_BASELINE_CACHE_FILE);
    await fs.promises.writeFile(cacheFilePath, Buffer.from("not json", "utf8"));
    const loaded = await loadCachedBaseline({
      userDataPath: tempDir,
      game: "wh3",
      currentVanillaSignatures: [],
    });
    expect(loaded).toBeNull();
  });

  it("save failures do not throw", async () => {
    // Non-existent dir → fs.writeFile rejects, save should swallow it.
    const bogusDir = nodePath.join(tempDir, "does", "not", "exist");
    await expect(
      saveCachedBaseline({ userDataPath: bogusDir, payload: buildPayload([]) })
    ).resolves.toBeUndefined();
  });
});

describe("getOrBuildVanillaBaseline", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(nodePath.join(tmpdir(), "wh3mm-baseline-flow-"));
  });

  afterEach(async () => {
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("returns rebuilt=true on first call and rebuilt=false on second (cache hit)", async () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [makeDbPackedFile("units_tables", ["alpha"])]),
    ];
    const sigs = [{ path: "/data/data__.pack", size: 100, mtimeMs: 1 }];

    const firstProgress: Array<[number, number, string]> = [];
    const first = await getOrBuildVanillaBaseline({
      userDataPath: tempDir,
      game: "wh3",
      vanillaPacks: packs,
      currentVanillaSignatures: sigs,
      onProgress: (c, t, n) => firstProgress.push([c, t, n]),
    });
    expect(first.rebuilt).toBe(true);
    expect(first.baseline.knownTableKeys.get("units_tables")?.has("alpha")).toBe(true);
    expect(firstProgress.length).toBeGreaterThan(0);

    const secondProgress: Array<[number, number, string]> = [];
    const second = await getOrBuildVanillaBaseline({
      userDataPath: tempDir,
      game: "wh3",
      vanillaPacks: packs,
      currentVanillaSignatures: sigs,
      onProgress: (c, t, n) => secondProgress.push([c, t, n]),
    });
    expect(second.rebuilt).toBe(false);
    expect(second.baseline.knownTableKeys.get("units_tables")?.has("alpha")).toBe(true);
    // Cache hit path does not iterate packs, so no progress events.
    expect(secondProgress).toEqual([]);
  });

  it("rebuilds when a vanilla pack signature drifts between runs", async () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [makeDbPackedFile("units_tables", ["alpha"])]),
    ];
    const sigsOld = [{ path: "/data/data__.pack", size: 100, mtimeMs: 1 }];
    const sigsNew = [{ path: "/data/data__.pack", size: 100, mtimeMs: 2 }]; // mtime drift

    const first = await getOrBuildVanillaBaseline({
      userDataPath: tempDir,
      game: "wh3",
      vanillaPacks: packs,
      currentVanillaSignatures: sigsOld,
    });
    expect(first.rebuilt).toBe(true);

    const second = await getOrBuildVanillaBaseline({
      userDataPath: tempDir,
      game: "wh3",
      vanillaPacks: packs,
      currentVanillaSignatures: sigsNew,
    });
    expect(second.rebuilt).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Phase 4 (baseline v2): vanillaCellValues extraction + lookup
// ---------------------------------------------------------------------------

interface RichDbVersion {
  version: number;
  fields: Array<{
    name: string;
    field_type: string;
    is_key: boolean;
  }>;
}

const makeRichDbField = (
  name: string,
  is_key = false,
  field_type = "StringU8"
): RichDbVersion["fields"][number] => ({ name, field_type, is_key });

interface RichRowSpec {
  /** PK value (the value of the single is_key field). */
  pk: string;
  /** Map of non-key column name → stringified value. */
  cols?: Record<string, string>;
}

// Build a synthetic packed file with a custom dbVersion + row data. Each
// row resolves to `[pkCell, ...colCells]` shape — column order matches
// dbVersion.fields after the key field. The mocked resolveKeyValue reads
// `__value`, so each cell carries `{ fields: { __value } }`.
const makeRichDbPackedFile = (
  tableName: string,
  dbVersion: RichDbVersion,
  rows: RichRowSpec[]
): PackedFile => {
  const keyIdx = dbVersion.fields.findIndex((f) => f.is_key);
  const colIndices = dbVersion.fields
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => !f.is_key);

  const synthRows = rows.map((spec) => {
    const row: Array<{ fields: { __value: string } } | undefined> = new Array(
      dbVersion.fields.length
    );
    if (keyIdx >= 0) row[keyIdx] = { fields: { __value: spec.pk } };
    for (const { f, i } of colIndices) {
      const v = spec.cols?.[f.name] ?? "";
      row[i] = { fields: { __value: v } };
    }
    return row;
  });

  return {
    name: `db\\${tableName}\\data__`,
    file_size: 0,
    start_pos: 0,
    schemaFields: [{ __rows: synthRows }] as unknown as PackedFile["schemaFields"],
    // The mocked getDBVersionByTableName picks this up.
    __dbVersion: dbVersion,
  } as unknown as PackedFile;
};

const unitsRichVersion: RichDbVersion = {
  version: 1,
  fields: [
    makeRichDbField("key", true, "StringU8"),
    makeRichDbField("hit_points", false, "I32"),
    makeRichDbField("armour", false, "I32"),
  ],
};

describe("extractVanillaBaselinePayload — vanillaCellValues (v2)", () => {
  it("records every non-key column value keyed by PK, dropping empties", () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        makeRichDbPackedFile("units_tables", unitsRichVersion, [
          { pk: "wh3_unit_foo", cols: { hit_points: "100", armour: "30" } },
          { pk: "wh3_unit_bar", cols: { hit_points: "150", armour: "" } }, // armour empty → dropped
        ]),
      ]),
    ];

    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.vanillaCellValues).toEqual({
      units_tables: {
        wh3_unit_foo: { hit_points: "100", armour: "30" },
        wh3_unit_bar: { hit_points: "150" }, // armour absent because empty
      },
    });
  });

  it("v1 knownTableKeys still tracks PKs of referenceable tables alongside v2 cells", () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        makeRichDbPackedFile("units_tables", unitsRichVersion, [
          { pk: "wh3_unit_foo", cols: { hit_points: "100" } },
        ]),
      ]),
    ];
    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.knownTableKeys).toEqual({ units_tables: ["wh3_unit_foo"] });
    expect(payload.vanillaCellValues.units_tables.wh3_unit_foo).toEqual({ hit_points: "100" });
  });

  it("skips multi-key tables — keeps shape consistent with packTableCollisions", () => {
    const multiKeyVersion: RichDbVersion = {
      version: 1,
      fields: [
        makeRichDbField("primary_key", true),
        makeRichDbField("secondary_key", true),
        makeRichDbField("payload", false),
      ],
    };
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        makeRichDbPackedFile("composite_tables", multiKeyVersion, [
          { pk: "x", cols: { payload: "p1" } },
        ]),
      ]),
    ];
    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.vanillaCellValues).toEqual({});
  });

  it("records cell values even for tables outside gameToReferences", () => {
    // gameToReferences mock has {units_tables, buildings_tables}; this
    // table is in neither. v1 knownTableKeys ignores it; v2 still tracks
    // its column values because the column-diff detector might collide
    // on it.
    const offRefVersion: RichDbVersion = {
      version: 1,
      fields: [makeRichDbField("key", true), makeRichDbField("data", false)],
    };
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        makeRichDbPackedFile("offref_tables", offRefVersion, [
          { pk: "row_a", cols: { data: "v1" } },
        ]),
      ]),
    ];
    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.knownTableKeys).toEqual({});
    expect(payload.vanillaCellValues).toEqual({
      offref_tables: { row_a: { data: "v1" } },
    });
  });

  it("later vanilla packs overwrite earlier values for the same (table, pk, col)", () => {
    // CA DLC packs sometimes patch base-game rows; reflect that by giving
    // the load order's later pack the win.
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        makeRichDbPackedFile("units_tables", unitsRichVersion, [
          { pk: "wh3_unit_foo", cols: { hit_points: "100" } },
        ]),
      ]),
      makeVanillaPack("data_dlc01.pack", [
        makeRichDbPackedFile("units_tables", unitsRichVersion, [
          { pk: "wh3_unit_foo", cols: { hit_points: "120" } },
        ]),
      ]),
    ];
    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.vanillaCellValues.units_tables.wh3_unit_foo.hit_points).toBe("120");
  });

  it("rows without a resolvable PK contribute nothing", () => {
    const packs: Pack[] = [
      makeVanillaPack("data__.pack", [
        makeRichDbPackedFile("units_tables", unitsRichVersion, [
          { pk: "", cols: { hit_points: "100" } }, // PK resolves to "" → skipped
        ]),
      ]),
    ];
    const payload = extractVanillaBaselinePayload(packs, "wh3", []);
    expect(payload.vanillaCellValues).toEqual({});
  });
});

describe("lookupVanillaCellValue", () => {
  const baseline = materializeBaseline({
    version: VANILLA_BASELINE_CACHE_VERSION,
    game: "wh3",
    vanillaPackSignatures: [],
    knownTableKeys: {},
    vanillaCellValues: {
      units_tables: {
        wh3_unit_foo: { hit_points: "100", armour: "30" },
      },
    },
  });

  it("returns the recorded value when all three layers exist", () => {
    expect(lookupVanillaCellValue(baseline, "units_tables", "wh3_unit_foo", "hit_points")).toBe(
      "100"
    );
  });

  it("returns undefined when the table is absent", () => {
    expect(lookupVanillaCellValue(baseline, "buildings_tables", "x", "y")).toBeUndefined();
  });

  it("returns undefined when the PK is absent", () => {
    expect(
      lookupVanillaCellValue(baseline, "units_tables", "wh3_unit_does_not_exist", "hit_points")
    ).toBeUndefined();
  });

  it("returns undefined when the column is absent", () => {
    expect(
      lookupVanillaCellValue(baseline, "units_tables", "wh3_unit_foo", "morale")
    ).toBeUndefined();
  });
});

describe("baseline v1 cache invalidation under v2", () => {
  it("a v1 cache file is rejected by the v2 loader", async () => {
    // Standalone test (no shared tempDir): write a hand-rolled v1 payload
    // and verify the loader returns null because version 1 ≠ current 2.
    const tempDir = await mkdtemp(nodePath.join(tmpdir(), "wh3mm-baseline-v1-"));
    try {
      const v1Payload = {
        version: 1,
        game: "wh3",
        vanillaPackSignatures: [{ path: "/data/a.pack", size: 100, mtimeMs: 1 }],
        knownTableKeys: { units_tables: ["alpha"] },
      };
      const cacheFile = nodePath.join(tempDir, VANILLA_BASELINE_CACHE_FILE);
      await fs.promises.writeFile(cacheFile, Buffer.from(JSON.stringify(v1Payload), "utf8"));

      const loaded = await loadCachedBaseline({
        userDataPath: tempDir,
        game: "wh3",
        currentVanillaSignatures: [{ path: "/data/a.pack", size: 100, mtimeMs: 1 }],
      });
      expect(loaded).toBeNull();
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
