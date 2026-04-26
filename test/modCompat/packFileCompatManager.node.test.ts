import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CellConflict, Pack, PackTableCollision } from "../../src/packFileTypes";
import type { VanillaBaseline } from "../../src/modCompat/vanillaBaseline";

// The orchestrator pulls in a lot of machinery (worker threads, native zstd
// via the baseline module, the Steam app data store, the bundled schema
// JSON). We want to exercise *just* the Phase 4d wire-in: that
// `getCompatData`
//   1. invokes `findColumnLevelDiffs` with the post-suppression collisions,
//   2. runs `classifyCellConflicts` only when a baseline is provided,
//   3. attaches the resulting `packCellConflicts` to the returned object,
//   4. and that the severity ranker tallies cell conflicts on top.
//
// Stubbing `./columnLevelDiff` is enough to control the wiring; everything
// else can run for real with empty packs (every detector returns []).

const findColumnLevelDiffsMock = vi.fn();
const classifyCellConflictsMock = vi.fn();

vi.mock("../../src/modCompat/columnLevelDiff", () => ({
  findColumnLevelDiffs: (...args: unknown[]) => findColumnLevelDiffsMock(...args),
  classifyCellConflicts: (...args: unknown[]) => classifyCellConflictsMock(...args),
}));

// The baseline module is imported transitively (for the type) and it
// loads `@mongodb-js/zstd`, a native binary that isn't available in the
// sandbox. Identity-passthrough mock keeps the import tree resolvable.
vi.mock("@mongodb-js/zstd", () => ({
  compress: async (buf: Buffer) => buf,
  decompress: async (buf: Buffer) => buf,
}));

// `packFileSerializer` transitively pulls in `ipcMainListeners` which
// requires Electron; the sandbox can't install Electron so just importing
// the module fails with "Electron failed to install correctly". Stub it
// out with empty implementations — every detector returns `[]` on empty
// packs without ever exercising these helpers, so the stubs never run.
vi.mock("../../src/packFileSerializer", () => ({
  chunkSchemaIntoRows: () => [],
  getDBVersionByTableName: () => undefined,
  matchDBFileRegex: /^db\\(.*?)\\/,
  resolveKeyValue: () => "",
  readPack: vi.fn(),
  readPackHeader: vi.fn(),
  amendSchemaField: vi.fn(),
}));

// The orchestrator imports the schema at module load time. Provide the
// thinnest possible shape so importing the module is cheap.
vi.mock("../../schema/schema_wh3.json", () => ({ default: {} }));

// `appData.allVanillaPackNames` is read by the vanilla-coexistence
// suppression pass. With empty packs this list never matters, but the
// import has to resolve, so stub it to a known shape.
vi.mock("../../src/appData", () => ({
  default: { allVanillaPackNames: [] as string[] },
}));

import { getCompatData } from "../../src/modCompat/packFileCompatManager";

const makeCellConflict = (overrides: Partial<CellConflict> = {}): CellConflict => ({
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

const makeBaseline = (): VanillaBaseline => ({
  knownTableKeys: new Map(),
  vanillaCellValues: {},
});

beforeEach(() => {
  findColumnLevelDiffsMock.mockReset();
  classifyCellConflictsMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("getCompatData — Phase 4d wire-in", () => {
  it("invokes findColumnLevelDiffs with the post-suppression packTableCollisions", () => {
    findColumnLevelDiffsMock.mockReturnValue([]);

    getCompatData([] as Pack[]);

    expect(findColumnLevelDiffsMock).toHaveBeenCalledTimes(1);
    const [packsArg, collisionsArg] = findColumnLevelDiffsMock.mock.calls[0] as [
      Pack[],
      PackTableCollision[]
    ];
    expect(packsArg).toEqual([]);
    // Empty packs ⇒ no detectors fire ⇒ suppression pass leaves
    // packTableCollisions undefined; the wire-in normalises that to [].
    expect(Array.isArray(collisionsArg)).toBe(true);
    expect(collisionsArg).toEqual([]);
  });

  it("does NOT call classifyCellConflicts when no baseline is provided", () => {
    const structural = [makeCellConflict()];
    findColumnLevelDiffsMock.mockReturnValue(structural);

    const result = getCompatData([] as Pack[]);

    expect(classifyCellConflictsMock).not.toHaveBeenCalled();
    expect(result.packCellConflicts).toBe(structural);
  });

  it("runs classifyCellConflicts and surfaces its output when a baseline is provided", () => {
    const structural = [makeCellConflict({ classification: "no-baseline" })];
    const classified = [
      makeCellConflict({ classification: "both-diverge", vanillaValue: "50" }),
    ];
    findColumnLevelDiffsMock.mockReturnValue(structural);
    classifyCellConflictsMock.mockReturnValue(classified);

    const baseline = makeBaseline();
    const result = getCompatData([] as Pack[], undefined, baseline);

    expect(classifyCellConflictsMock).toHaveBeenCalledTimes(1);
    expect(classifyCellConflictsMock).toHaveBeenCalledWith(structural, baseline);
    expect(result.packCellConflicts).toBe(classified);
  });

  it("severity ranker tallies cell conflicts surfaced by the wire-in", () => {
    const structural = [
      makeCellConflict({
        firstPackName: "a.pack",
        secondPackName: "b.pack",
        primaryKeyValue: "row1",
        columnName: "hp",
      }),
    ];
    findColumnLevelDiffsMock.mockReturnValue(structural);

    const result = getCompatData([] as Pack[]);

    expect(result.severityHistogram).toBeDefined();
    expect(result.severityAnnotations).toBeDefined();
    // no-baseline cell conflicts land at Medium (per severityRanker).
    expect(result.severityHistogram?.Medium ?? 0).toBeGreaterThanOrEqual(1);
    expect(result.severityAnnotations?.packCellConflicts).toBeDefined();
    const annKey =
      "a.pack|b.pack|db\\units_tables\\data|db\\units_tables\\data|row1|hp";
    expect(result.severityAnnotations?.packCellConflicts?.[annKey]).toBe("Medium");
  });

  it("returns a populated PackCollisions even when column-diff produces nothing", () => {
    findColumnLevelDiffsMock.mockReturnValue([]);

    const result = getCompatData([] as Pack[]);

    expect(result.packCellConflicts).toEqual([]);
    expect(result.severityAnnotations?.packCellConflicts).toEqual({});
  });
});
