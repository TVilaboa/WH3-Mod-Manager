import { describe, expect, it } from "vitest";

import {
  applySeverityFilter,
  cellConflictKey,
  emptyAnnotations,
  emptyHistogram,
  fileAnalysisErrorKey,
  missingFileRefKey,
  missingTableReferenceKey,
  packFileCollisionKey,
  packTableCollisionKey,
  rankPackCollisions,
  scriptListenerCollisionKey,
  SEVERITY_ORDER,
  severityForCellConflict,
  severityForFileAnalysisError,
  severityForMissingFileRef,
  severityForMissingTableReference,
  severityForPackFileCollision,
  severityForPackTableCollision,
  severityForScriptListenerCollision,
  severityForUniqueIdsCollision,
  uniqueIdsCollisionKey,
} from "../../src/modCompat/severityRanker";
import {
  CellConflict,
  DBRefOrigin,
  FileAnalysisError,
  FileToFileReference,
  PackCollisions,
  PackFileCollision,
  PackTableCollision,
  ScriptListener,
  ScriptListenerCollision,
  UniqueId,
  UniqueIdsCollision,
} from "../../src/packFileTypes";

const emptyCollisions = (): PackCollisions => ({
  packFileCollisions: [],
  packTableCollisions: [],
  missingTableReferences: {},
  uniqueIdsCollisions: {},
  scriptListenerCollisions: {},
  packFileAnalysisErrors: {},
  missingFileRefs: {},
});

const makeUniqueId = (
  overrides: Partial<UniqueId> & Pick<UniqueId, "value" | "packName">
): UniqueId => ({
  packFileName: "data__",
  tableRow: [overrides.value],
  ...overrides,
});

const makeUniqueIdsCollision = (
  overrides: Partial<UniqueIdsCollision> &
    Pick<UniqueIdsCollision, "firstPackName" | "tableName" | "fieldName" | "value" | "valueTwo">
): UniqueIdsCollision => ({ ...overrides });

const makeListener = (
  overrides: Partial<ScriptListener> & Pick<ScriptListener, "value" | "packName">
): ScriptListener => ({
  packFileName: "script.lua",
  position: 0,
  ...overrides,
});

const makeListenerCollision = (
  overrides: Partial<ScriptListenerCollision> &
    Pick<ScriptListenerCollision, "firstPackName" | "value" | "valueTwo">
): ScriptListenerCollision => ({
  packFileName: "script.lua",
  ...overrides,
});

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe("SEVERITY_ORDER", () => {
  it("lists tiers from most to least severe", () => {
    expect(SEVERITY_ORDER).toEqual(["Critical", "High", "Medium", "Low", "Info"]);
  });
});

describe("empty factories", () => {
  it("emptyHistogram initializes all tiers to zero", () => {
    expect(emptyHistogram()).toEqual({ Critical: 0, High: 0, Medium: 0, Low: 0, Info: 0 });
  });

  it("emptyAnnotations initializes every detector bucket", () => {
    const a = emptyAnnotations();
    expect(a.packFileCollisions).toEqual({});
    expect(a.packTableCollisions).toEqual({});
    expect(a.missingTableReferences).toEqual({});
    expect(a.uniqueIdsCollisions).toEqual({});
    expect(a.scriptListenerCollisions).toEqual({});
    expect(a.packFileAnalysisErrors).toEqual({});
    expect(a.missingFileRefs).toEqual({});
    expect(a.packCellConflicts).toEqual({});
  });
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

// ---------------------------------------------------------------------------
// Per-detector rules (each pure function of the finding)
// ---------------------------------------------------------------------------

describe("per-detector severity rules", () => {
  it("uniqueIdsCollision → Critical (detector only runs on numeric-PK tables)", () => {
    const coll = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: makeUniqueId({ value: "42", packName: "mod_a.pack" }),
      valueTwo: makeUniqueId({ value: "42", packName: "mod_b.pack" }),
    });
    expect(severityForUniqueIdsCollision(coll)).toBe("Critical");
  });

  it("fileAnalysisError → Critical (broken Lua/XML is a hard break)", () => {
    const err: FileAnalysisError = {
      msg: "unexpected symbol near 'end'",
      packName: "mod_a.pack",
      packFileName: "script/foo.lua",
    };
    expect(severityForFileAnalysisError(err)).toBe("Critical");
  });

  it("missingFileRef → High (missing asset, silent fallback)", () => {
    const ref: FileToFileReference = {
      reference: "ui/skins/foo.png",
      packName: "mod_a.pack",
      packFileName: "ui/skins/mod_a.xml",
    };
    expect(severityForMissingFileRef(ref)).toBe("High");
  });

  it("missingTableReference → Medium in v1 (pessimistic until baseline wire-in)", () => {
    const ref: DBRefOrigin = {
      originDBFileName: "units_tables",
      targetDBFileName: "unit_stats_land_tables",
      value: "some_unit",
      originFieldName: "stats_ref",
      targetFieldName: "key",
      originFileSuffix: "data__",
    };
    expect(severityForMissingTableReference(ref)).toBe("Medium");
  });

  it("packTableCollision → Medium (column diff comes in Phase 4)", () => {
    const coll: PackTableCollision = {
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      fileName: "db/units_tables/data__",
      secondFileName: "db/units_tables/data__",
      key: "key",
      value: "some_unit",
    };
    expect(severityForPackTableCollision(coll)).toBe("Medium");
  });

  it("scriptListenerCollision → Medium (Lua body diff comes in Phase 5)", () => {
    const coll = makeListenerCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      value: makeListener({ value: "Foo", packName: "mod_a.pack" }),
      valueTwo: makeListener({ value: "Foo", packName: "mod_b.pack" }),
    });
    expect(severityForScriptListenerCollision(coll)).toBe("Medium");
  });

  it("packFileCollision → Info when same-size (byte-identical-ish)", () => {
    const coll: PackFileCollision = {
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      fileName: "ui/skins/icon.png",
      areSameSize: true,
    };
    expect(severityForPackFileCollision(coll)).toBe("Info");
  });

  it("packFileCollision → Medium when sizes differ", () => {
    const coll: PackFileCollision = {
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      fileName: "ui/skins/icon.png",
      areSameSize: false,
    };
    expect(severityForPackFileCollision(coll)).toBe("Medium");
  });

  it("packFileCollision → Medium when areSameSize is missing", () => {
    const coll: PackFileCollision = {
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      fileName: "ui/skins/icon.png",
    };
    expect(severityForPackFileCollision(coll)).toBe("Medium");
  });
});

// ---------------------------------------------------------------------------
// Key builders — deterministic and distinct across findings
// ---------------------------------------------------------------------------

describe("key builders", () => {
  it("packFileCollisionKey distinguishes different collisions", () => {
    const a: PackFileCollision = {
      firstPackName: "a.pack",
      secondPackName: "b.pack",
      fileName: "x.png",
    };
    const b: PackFileCollision = {
      firstPackName: "a.pack",
      secondPackName: "b.pack",
      fileName: "y.png",
    };
    expect(packFileCollisionKey(a)).not.toBe(packFileCollisionKey(b));
  });

  it("uniqueIdsCollisionKey handles missing secondPackName (intra-pack case)", () => {
    const coll = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: makeUniqueId({ value: "42", packName: "mod_a.pack" }),
      valueTwo: makeUniqueId({ value: "42", packName: "mod_a.pack" }),
    });
    expect(uniqueIdsCollisionKey(coll)).toBe("mod_a.pack||units_tables|id|42");
  });

  it("scriptListenerCollisionKey handles missing secondPackName", () => {
    const coll = makeListenerCollision({
      firstPackName: "mod_a.pack",
      value: makeListener({ value: "Foo", packName: "mod_a.pack" }),
      valueTwo: makeListener({ value: "Foo", packName: "mod_a.pack" }),
    });
    expect(scriptListenerCollisionKey(coll)).toBe("mod_a.pack||Foo|script.lua");
  });

  it("missingTableReferenceKey includes pack, origin, target, field, value, suffix", () => {
    const ref: DBRefOrigin = {
      originDBFileName: "units_tables",
      targetDBFileName: "unit_stats_land_tables",
      value: "my_unit",
      originFieldName: "stats_ref",
      targetFieldName: "key",
      originFileSuffix: "data__",
    };
    expect(missingTableReferenceKey("mod_a.pack", ref)).toBe(
      "mod_a.pack|units_tables|unit_stats_land_tables|stats_ref|my_unit|data__"
    );
  });

  it("packTableCollisionKey includes both file names (they may differ)", () => {
    const c: PackTableCollision = {
      firstPackName: "a.pack",
      secondPackName: "b.pack",
      fileName: "db/units_tables/data__",
      secondFileName: "db/units_tables/override__",
      key: "key",
      value: "some_unit",
    };
    expect(packTableCollisionKey(c)).toBe(
      "a.pack|b.pack|db/units_tables/data__|db/units_tables/override__|key|some_unit"
    );
  });

  it("fileAnalysisErrorKey tolerates missing line/col fields", () => {
    const err: FileAnalysisError = {
      msg: "bad syntax",
      packName: "mod_a.pack",
      packFileName: "script/foo.lua",
    };
    expect(fileAnalysisErrorKey("mod_a.pack", "script/foo.lua", err)).toBe(
      "mod_a.pack|script/foo.lua|||bad syntax"
    );
  });

  it("missingFileRefKey joins pack, origin file, ref packFileName, and reference", () => {
    const ref: FileToFileReference = {
      reference: "ui/skins/foo.png",
      packName: "mod_a.pack",
      packFileName: "ui/skins/mod_a.xml",
    };
    expect(missingFileRefKey("mod_a.pack", "ui/skins/mod_a.xml", ref)).toBe(
      "mod_a.pack|ui/skins/mod_a.xml|ui/skins/mod_a.xml|ui/skins/foo.png"
    );
  });
});

// ---------------------------------------------------------------------------
// rankPackCollisions end-to-end
// ---------------------------------------------------------------------------

describe("rankPackCollisions", () => {
  it("returns an all-zero histogram for empty input", () => {
    const { histogram, annotations } = rankPackCollisions(emptyCollisions());
    expect(histogram).toEqual(emptyHistogram());
    expect(annotations).toEqual(emptyAnnotations());
  });

  it("tallies each detector output into the right tier", () => {
    const uniqueIdsColl = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: makeUniqueId({ value: "42", packName: "mod_a.pack" }),
      valueTwo: makeUniqueId({ value: "42", packName: "mod_b.pack" }),
    });
    const listenerColl = makeListenerCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      value: makeListener({ value: "Foo", packName: "mod_a.pack" }),
      valueTwo: makeListener({ value: "Foo", packName: "mod_b.pack" }),
    });

    const input: PackCollisions = {
      packFileCollisions: [
        { firstPackName: "a.pack", secondPackName: "b.pack", fileName: "x.png", areSameSize: true },
        { firstPackName: "a.pack", secondPackName: "b.pack", fileName: "y.png", areSameSize: false },
      ],
      packTableCollisions: [
        {
          firstPackName: "a.pack",
          secondPackName: "b.pack",
          fileName: "db/units_tables/data__",
          secondFileName: "db/units_tables/data__",
          key: "key",
          value: "some_unit",
        },
      ],
      missingTableReferences: {
        "mod_a.pack": [
          {
            originDBFileName: "units_tables",
            targetDBFileName: "unit_stats_land_tables",
            value: "my_unit",
            originFieldName: "stats_ref",
            targetFieldName: "key",
            originFileSuffix: "data__",
          },
        ],
      },
      uniqueIdsCollisions: {
        // Detector pushes the same collision into both pack buckets — the
        // ranker must dedupe.
        "mod_a.pack": [uniqueIdsColl],
        "mod_b.pack": [uniqueIdsColl],
      },
      scriptListenerCollisions: {
        "mod_a.pack": [listenerColl],
        "mod_b.pack": [listenerColl],
      },
      packFileAnalysisErrors: {
        "mod_a.pack": {
          "script/foo.lua": [
            { msg: "bad", packName: "mod_a.pack", packFileName: "script/foo.lua" },
          ],
        },
      },
      missingFileRefs: {
        "mod_a.pack": {
          "ui/skins/mod_a.xml": [
            {
              reference: "ui/skins/foo.png",
              packName: "mod_a.pack",
              packFileName: "ui/skins/mod_a.xml",
            },
          ],
        },
      },
    };

    const { histogram, annotations } = rankPackCollisions(input);

    // 2 packFileCollisions (Info + Medium),
    // 1 packTableCollision (Medium),
    // 1 missingTableReference (Medium),
    // 1 uniqueIdsCollision (Critical — deduped across buckets),
    // 1 scriptListenerCollision (Medium — deduped across buckets),
    // 1 packFileAnalysisError (Critical),
    // 1 missingFileRef (High).
    expect(histogram).toEqual({ Critical: 2, High: 1, Medium: 4, Low: 0, Info: 1 });

    expect(Object.keys(annotations.packFileCollisions)).toHaveLength(2);
    expect(Object.keys(annotations.uniqueIdsCollisions)).toHaveLength(1); // deduped
    expect(Object.keys(annotations.scriptListenerCollisions)).toHaveLength(1); // deduped
    expect(Object.keys(annotations.packFileAnalysisErrors)).toHaveLength(1);
    expect(Object.keys(annotations.missingFileRefs)).toHaveLength(1);

    // Spot-check the actual tier on specific annotations
    const uniqKey = uniqueIdsCollisionKey(uniqueIdsColl);
    expect(annotations.uniqueIdsCollisions[uniqKey]).toBe("Critical");

    const listenerKey = scriptListenerCollisionKey(listenerColl);
    expect(annotations.scriptListenerCollisions[listenerKey]).toBe("Medium");
  });

  it("dedupes two-sided detector buckets so totals match unique findings", () => {
    // The same uniqueIds collision bucketed under both packs must only tally once.
    const coll = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: makeUniqueId({ value: "42", packName: "mod_a.pack" }),
      valueTwo: makeUniqueId({ value: "42", packName: "mod_b.pack" }),
    });
    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: {
        "mod_a.pack": [coll],
        "mod_b.pack": [coll],
      },
    };
    const { histogram } = rankPackCollisions(input);
    expect(histogram.Critical).toBe(1);
  });

  it("does not mutate the input PackCollisions", () => {
    const coll = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: makeUniqueId({ value: "42", packName: "mod_a.pack" }),
      valueTwo: makeUniqueId({ value: "42", packName: "mod_b.pack" }),
    });
    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: { "mod_a.pack": [coll] },
    };
    rankPackCollisions(input);
    expect(input.severityHistogram).toBeUndefined();
    expect(input.severityAnnotations).toBeUndefined();
    expect(input.uniqueIdsCollisions["mod_a.pack"]).toEqual([coll]);
  });
});

// ---------------------------------------------------------------------------
// applySeverityFilter — UI filter helper
// ---------------------------------------------------------------------------

/**
 * Build a fully-populated PackCollisions (+ ranked annotations/histogram) with
 * one finding per detector so filter tests can pick any single tier and check
 * that the corresponding bucket survives while the others drain.
 */
const makePopulatedRanked = (): PackCollisions => {
  const uniqColl = makeUniqueIdsCollision({
    firstPackName: "mod_a.pack",
    secondPackName: "mod_b.pack",
    tableName: "units_tables",
    fieldName: "id",
    value: makeUniqueId({ value: "42", packName: "mod_a.pack" }),
    valueTwo: makeUniqueId({ value: "42", packName: "mod_b.pack" }),
  });
  const listenerColl = makeListenerCollision({
    firstPackName: "mod_a.pack",
    secondPackName: "mod_b.pack",
    value: makeListener({ value: "Foo", packName: "mod_a.pack" }),
    valueTwo: makeListener({ value: "Foo", packName: "mod_b.pack" }),
  });
  const raw: PackCollisions = {
    packFileCollisions: [
      { firstPackName: "a.pack", secondPackName: "b.pack", fileName: "same.png", areSameSize: true }, // Info
      { firstPackName: "a.pack", secondPackName: "b.pack", fileName: "diff.png", areSameSize: false }, // Medium
    ],
    packTableCollisions: [
      {
        firstPackName: "a.pack",
        secondPackName: "b.pack",
        fileName: "db/units_tables/data__",
        secondFileName: "db/units_tables/data__",
        key: "key",
        value: "u1",
      }, // Medium
    ],
    missingTableReferences: {
      "mod_a.pack": [
        {
          originDBFileName: "units_tables",
          targetDBFileName: "unit_stats_land_tables",
          value: "my_unit",
          originFieldName: "stats_ref",
          targetFieldName: "key",
          originFileSuffix: "data__",
        }, // Medium
      ],
    },
    uniqueIdsCollisions: {
      "mod_a.pack": [uniqColl], // Critical (deduped across both buckets)
      "mod_b.pack": [uniqColl],
    },
    scriptListenerCollisions: {
      "mod_a.pack": [listenerColl], // Medium (deduped across both buckets)
      "mod_b.pack": [listenerColl],
    },
    packFileAnalysisErrors: {
      "mod_a.pack": {
        "script/foo.lua": [
          { msg: "bad", packName: "mod_a.pack", packFileName: "script/foo.lua" }, // Critical
        ],
      },
    },
    missingFileRefs: {
      "mod_a.pack": {
        "ui/skins/mod_a.xml": [
          {
            reference: "ui/skins/foo.png",
            packName: "mod_a.pack",
            packFileName: "ui/skins/mod_a.xml",
          }, // High
        ],
      },
    },
  };
  const { histogram, annotations } = rankPackCollisions(raw);
  return { ...raw, severityHistogram: histogram, severityAnnotations: annotations };
};

describe("applySeverityFilter", () => {
  it('"All" is a zero-copy passthrough', () => {
    const input = makePopulatedRanked();
    const out = applySeverityFilter(input, "All");
    expect(out).toBe(input);
  });

  it("returns input unchanged when severityAnnotations are missing (legacy data)", () => {
    const input: PackCollisions = {
      ...makePopulatedRanked(),
      severityAnnotations: undefined,
    };
    const out = applySeverityFilter(input, "Critical");
    expect(out).toBe(input);
  });

  it("Critical filter keeps only Critical findings across every detector bucket", () => {
    const input = makePopulatedRanked();
    const out = applySeverityFilter(input, "Critical");

    // Flat arrays: both packFile entries are Info/Medium → both drop.
    expect(out.packFileCollisions).toEqual([]);
    expect(out.packTableCollisions).toEqual([]);

    // Medium-only bucket drains entirely (and the pack key drops).
    expect(out.missingTableReferences).toEqual({});
    expect(out.scriptListenerCollisions).toEqual({});

    // Critical survives — uniqueIds dedup is by KEY, but the outer Record
    // still has both pack entries because each independently filtered to a
    // non-empty array.
    expect(Object.keys(out.uniqueIdsCollisions).sort()).toEqual(["mod_a.pack", "mod_b.pack"]);
    expect(out.uniqueIdsCollisions["mod_a.pack"]).toHaveLength(1);
    expect(out.uniqueIdsCollisions["mod_b.pack"]).toHaveLength(1);

    // Nested Critical survives intact.
    expect(out.packFileAnalysisErrors["mod_a.pack"]["script/foo.lua"]).toHaveLength(1);

    // Nested High drains.
    expect(out.missingFileRefs).toEqual({});
  });

  it("High filter keeps only missingFileRefs in this fixture", () => {
    const input = makePopulatedRanked();
    const out = applySeverityFilter(input, "High");

    expect(out.packFileCollisions).toEqual([]);
    expect(out.packTableCollisions).toEqual([]);
    expect(out.missingTableReferences).toEqual({});
    expect(out.uniqueIdsCollisions).toEqual({});
    expect(out.scriptListenerCollisions).toEqual({});
    expect(out.packFileAnalysisErrors).toEqual({});

    expect(Object.keys(out.missingFileRefs)).toEqual(["mod_a.pack"]);
    expect(out.missingFileRefs["mod_a.pack"]["ui/skins/mod_a.xml"]).toHaveLength(1);
  });

  it("Medium filter keeps one of two packFileCollisions (the non-same-size one) and table/ref/listener Mediums", () => {
    const input = makePopulatedRanked();
    const out = applySeverityFilter(input, "Medium");

    expect(out.packFileCollisions).toHaveLength(1);
    expect(out.packFileCollisions[0].fileName).toBe("diff.png");

    expect(out.packTableCollisions).toHaveLength(1);
    expect(Object.keys(out.missingTableReferences)).toEqual(["mod_a.pack"]);
    expect(Object.keys(out.scriptListenerCollisions).sort()).toEqual([
      "mod_a.pack",
      "mod_b.pack",
    ]);

    // Critical/High/Info drain out.
    expect(out.uniqueIdsCollisions).toEqual({});
    expect(out.packFileAnalysisErrors).toEqual({});
    expect(out.missingFileRefs).toEqual({});
  });

  it("Info filter keeps only the same-size packFileCollision", () => {
    const input = makePopulatedRanked();
    const out = applySeverityFilter(input, "Info");

    expect(out.packFileCollisions).toHaveLength(1);
    expect(out.packFileCollisions[0].fileName).toBe("same.png");
    expect(out.packTableCollisions).toEqual([]);
    expect(out.missingTableReferences).toEqual({});
    expect(out.uniqueIdsCollisions).toEqual({});
    expect(out.scriptListenerCollisions).toEqual({});
    expect(out.packFileAnalysisErrors).toEqual({});
    expect(out.missingFileRefs).toEqual({});
  });

  it("Low filter yields empty buckets when no Low findings exist", () => {
    const input = makePopulatedRanked();
    const out = applySeverityFilter(input, "Low");

    expect(out.packFileCollisions).toEqual([]);
    expect(out.packTableCollisions).toEqual([]);
    expect(out.missingTableReferences).toEqual({});
    expect(out.uniqueIdsCollisions).toEqual({});
    expect(out.scriptListenerCollisions).toEqual({});
    expect(out.packFileAnalysisErrors).toEqual({});
    expect(out.missingFileRefs).toEqual({});
  });

  it("carries severityHistogram + severityAnnotations through unchanged so UI can show unfiltered totals", () => {
    const input = makePopulatedRanked();
    const out = applySeverityFilter(input, "Critical");
    expect(out.severityHistogram).toBe(input.severityHistogram);
    expect(out.severityAnnotations).toBe(input.severityAnnotations);
  });

  it("does not mutate the input PackCollisions", () => {
    const input = makePopulatedRanked();
    const beforeFiles = [...input.packFileCollisions];
    const beforeMissing = JSON.parse(JSON.stringify(input.missingFileRefs));
    const beforeUniq = JSON.parse(JSON.stringify(input.uniqueIdsCollisions));
    applySeverityFilter(input, "Critical");
    expect(input.packFileCollisions).toEqual(beforeFiles);
    expect(input.missingFileRefs).toEqual(beforeMissing);
    expect(input.uniqueIdsCollisions).toEqual(beforeUniq);
  });

  it("drops empty nested file buckets but keeps pack buckets with at least one surviving file", () => {
    // Construct: one pack with two files — one file has a Critical error,
    // the other only a High-ish error. We model that with two nested fileAnalysisErrors,
    // but fileAnalysisError is always Critical, so we use missingFileRefs (High)
    // vs a fake-but-unannotated key path instead. Simpler: two pack keys where
    // only one has Critical content after filtering; the other should vanish.
    const input: PackCollisions = {
      ...emptyCollisions(),
      packFileAnalysisErrors: {
        "mod_a.pack": {
          "script/a.lua": [{ msg: "x", packName: "mod_a.pack", packFileName: "script/a.lua" }],
        },
        "mod_b.pack": {
          "script/b.lua": [{ msg: "y", packName: "mod_b.pack", packFileName: "script/b.lua" }],
        },
      },
    };
    const { histogram, annotations } = rankPackCollisions(input);
    // Drop one annotation so that pack filter empties it out.
    const bKey = fileAnalysisErrorKey("mod_b.pack", "script/b.lua", {
      msg: "y",
      packName: "mod_b.pack",
      packFileName: "script/b.lua",
    });
    delete annotations.packFileAnalysisErrors[bKey];

    const withAnnotations: PackCollisions = {
      ...input,
      severityHistogram: histogram,
      severityAnnotations: annotations,
    };
    const out = applySeverityFilter(withAnnotations, "Critical");
    expect(Object.keys(out.packFileAnalysisErrors)).toEqual(["mod_a.pack"]);
  });
});

// ---------------------------------------------------------------------------
// CellConflict — Phase 4a
// ---------------------------------------------------------------------------

describe("severityForCellConflict", () => {
  it("no-baseline → Medium (Phase 4a default)", () => {
    expect(severityForCellConflict(makeCellConflict({ classification: "no-baseline" }))).toBe(
      "Medium"
    );
  });

  it("undefined classification → Medium (defensive default)", () => {
    expect(severityForCellConflict(makeCellConflict({ classification: undefined }))).toBe(
      "Medium"
    );
  });

  it("both-equal-vanilla-but-redundant → Info", () => {
    expect(
      severityForCellConflict(
        makeCellConflict({ classification: "both-equal-vanilla-but-redundant" })
      )
    ).toBe("Info");
  });

  it("one-keeps-vanilla → High", () => {
    expect(severityForCellConflict(makeCellConflict({ classification: "one-keeps-vanilla" }))).toBe(
      "High"
    );
  });

  it("both-diverge → High", () => {
    expect(severityForCellConflict(makeCellConflict({ classification: "both-diverge" }))).toBe(
      "High"
    );
  });
});

describe("cellConflictKey", () => {
  it("encodes the canonical pack pair, files, PK value, and column", () => {
    const c = makeCellConflict();
    expect(cellConflictKey(c)).toBe(
      "mod_a.pack|mod_b.pack|db\\units_tables\\data__|db\\units_tables\\data__|wh3_unit_foo|hit_points"
    );
  });

  it("differs when only the column name changes", () => {
    expect(cellConflictKey(makeCellConflict({ columnName: "armour" }))).not.toBe(
      cellConflictKey(makeCellConflict({ columnName: "hit_points" }))
    );
  });
});

describe("rankPackCollisions — packCellConflicts", () => {
  it("tallies cell conflicts and writes annotations", () => {
    const input: PackCollisions = {
      ...emptyCollisions(),
      packCellConflicts: [
        makeCellConflict({ columnName: "hit_points" }),
        makeCellConflict({ columnName: "armour", classification: "one-keeps-vanilla" }),
        makeCellConflict({
          columnName: "morale",
          classification: "both-equal-vanilla-but-redundant",
        }),
      ],
    };
    const { histogram, annotations } = rankPackCollisions(input);
    expect(histogram).toEqual({ Critical: 0, High: 1, Medium: 1, Low: 0, Info: 1 });
    expect(annotations.packCellConflicts).toBeDefined();
    expect(Object.keys(annotations.packCellConflicts ?? {})).toHaveLength(3);
  });

  it("dedupes cell conflicts by (pair, files, PK, column)", () => {
    const c = makeCellConflict({ columnName: "hit_points" });
    const input: PackCollisions = {
      ...emptyCollisions(),
      packCellConflicts: [c, { ...c }],
    };
    const { histogram, annotations } = rankPackCollisions(input);
    expect(histogram.Medium).toBe(1);
    expect(Object.keys(annotations.packCellConflicts ?? {})).toHaveLength(1);
  });

  it("absent packCellConflicts → no annotation bucket mutation beyond default", () => {
    const { annotations } = rankPackCollisions(emptyCollisions());
    expect(annotations.packCellConflicts).toEqual({});
  });
});

describe("applySeverityFilter — packCellConflicts", () => {
  const buildRanked = (cells: CellConflict[]): PackCollisions => {
    const input: PackCollisions = { ...emptyCollisions(), packCellConflicts: cells };
    const { histogram, annotations } = rankPackCollisions(input);
    return { ...input, severityHistogram: histogram, severityAnnotations: annotations };
  };

  it("All passes packCellConflicts through unchanged (zero-copy on whole input)", () => {
    const ranked = buildRanked([
      makeCellConflict({ columnName: "hit_points" }),
      makeCellConflict({ columnName: "armour", classification: "one-keeps-vanilla" }),
    ]);
    expect(applySeverityFilter(ranked, "All")).toBe(ranked);
  });

  it("missing annotations → input passed through (back-compat)", () => {
    const input: PackCollisions = {
      ...emptyCollisions(),
      packCellConflicts: [makeCellConflict()],
    };
    expect(applySeverityFilter(input, "Medium")).toBe(input);
  });

  it("Medium filter keeps no-baseline cells, drops Info/High", () => {
    const ranked = buildRanked([
      makeCellConflict({ columnName: "hit_points", classification: "no-baseline" }),
      makeCellConflict({ columnName: "armour", classification: "one-keeps-vanilla" }),
      makeCellConflict({
        columnName: "morale",
        classification: "both-equal-vanilla-but-redundant",
      }),
    ]);
    const out = applySeverityFilter(ranked, "Medium");
    expect(out.packCellConflicts).toHaveLength(1);
    expect(out.packCellConflicts?.[0].columnName).toBe("hit_points");
  });

  it("High filter keeps both High classifications", () => {
    const ranked = buildRanked([
      makeCellConflict({ columnName: "armour", classification: "one-keeps-vanilla" }),
      makeCellConflict({ columnName: "speed", classification: "both-diverge" }),
      makeCellConflict({ columnName: "hit_points", classification: "no-baseline" }),
    ]);
    const out = applySeverityFilter(ranked, "High");
    expect(out.packCellConflicts).toHaveLength(2);
    expect(out.packCellConflicts?.map((c) => c.columnName).sort()).toEqual(["armour", "speed"]);
  });

  it("Info filter keeps redundant overwrites", () => {
    const ranked = buildRanked([
      makeCellConflict({
        columnName: "morale",
        classification: "both-equal-vanilla-but-redundant",
      }),
      makeCellConflict({ columnName: "hit_points", classification: "no-baseline" }),
    ]);
    const out = applySeverityFilter(ranked, "Info");
    expect(out.packCellConflicts).toHaveLength(1);
    expect(out.packCellConflicts?.[0].columnName).toBe("morale");
  });

  it("does not mutate the input list", () => {
    const cells = [
      makeCellConflict({ columnName: "hit_points", classification: "no-baseline" }),
      makeCellConflict({ columnName: "armour", classification: "one-keeps-vanilla" }),
    ];
    const ranked = buildRanked(cells);
    const before = ranked.packCellConflicts!.slice();
    applySeverityFilter(ranked, "High");
    expect(ranked.packCellConflicts).toEqual(before);
  });

  it("undefined packCellConflicts stays undefined after filtering", () => {
    const input: PackCollisions = { ...emptyCollisions() };
    const { histogram, annotations } = rankPackCollisions(input);
    const ranked: PackCollisions = {
      ...input,
      severityHistogram: histogram,
      severityAnnotations: annotations,
    };
    const out = applySeverityFilter(ranked, "Medium");
    expect(out.packCellConflicts).toBeUndefined();
  });
});
