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
// construct valid binary schema data.
vi.mock("../../src/packFileSerializer", () => ({
  getDBVersionByTableName: vi.fn((_packFile: unknown, dbName: string) => ({
    version: 1,
    fields: [{ name: "key", field_type: "StringU8", is_key: true }],
    __dbName: dbName,
  })),
  chunkSchemaIntoRows: vi.fn((schemaFields: Array<{ __rows: Array<Array<{ __value: string }>> }>) => {
    // Expect schemaFields[0].__rows to be the synthetic row list
    const first = schemaFields[0];
    if (!first || !("__rows" in first)) return [];
    return (first as { __rows: Array<Array<{ __value: string }>> }).__rows;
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
  VanillaBaselinePayload,
  extractVanillaBaselinePayload,
  getOrBuildVanillaBaseline,
  loadCachedBaseline,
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

    expect(payload.version).toBe(1);
    expect(payload.game).toBe("wh3");
    expect(payload.knownTableKeys).toEqual({
      units_tables: ["alpha", "beta", "gamma", "zeta"],
      buildings_tables: ["b1"],
    });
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
      version: 1,
      game: "wh3",
      vanillaPackSignatures: [],
      knownTableKeys: {
        units_tables: ["alpha", "beta"],
      },
    };
    const baseline = materializeBaseline(payload);
    expect(baseline.knownTableKeys.get("units_tables")?.has("alpha")).toBe(true);
    expect(baseline.knownTableKeys.get("units_tables")?.has("gamma")).toBe(false);
    expect(baseline.knownTableKeys.has("buildings_tables")).toBe(false);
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
    version: 1,
    game: "wh3",
    vanillaPackSignatures: signatures,
    knownTableKeys: { units_tables: ["alpha"] },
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
