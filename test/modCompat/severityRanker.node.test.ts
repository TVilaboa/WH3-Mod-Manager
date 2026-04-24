import { describe, expect, it } from "vitest";

import {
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
  });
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
