import { describe, expect, it } from "vitest";

import { partitionVanillaCoexistence } from "../../src/modCompat/vanillaCoexistenceSuppression";
import {
  PackCollisions,
  ScriptListener,
  ScriptListenerCollision,
  UniqueId,
  UniqueIdsCollision,
} from "../../src/packFileTypes";

const makeUniqueId = (overrides: Partial<UniqueId> & Pick<UniqueId, "value" | "packName">): UniqueId => ({
  packFileName: "data__",
  tableRow: [overrides.value],
  ...overrides,
});

const makeUniqueIdsCollision = (
  overrides: Partial<UniqueIdsCollision> &
    Pick<UniqueIdsCollision, "firstPackName" | "tableName" | "fieldName" | "value" | "valueTwo">
): UniqueIdsCollision => ({
  ...overrides,
});

const makeListener = (
  overrides: Partial<ScriptListener> & Pick<ScriptListener, "value" | "packName">
): ScriptListener => ({
  packFileName: "script.lua",
  position: 0,
  ...overrides,
});

const makeScriptListenerCollision = (
  overrides: Partial<ScriptListenerCollision> &
    Pick<ScriptListenerCollision, "firstPackName" | "value" | "valueTwo">
): ScriptListenerCollision => ({
  packFileName: "script.lua",
  ...overrides,
});

const emptyCollisions = (): PackCollisions => ({
  packFileCollisions: [],
  packTableCollisions: [],
  missingTableReferences: {},
  uniqueIdsCollisions: {},
  scriptListenerCollisions: {},
  packFileAnalysisErrors: {},
  missingFileRefs: {},
});

describe("partitionVanillaCoexistence", () => {
  it("suppresses uniqueIds collisions where the first pack is vanilla", () => {
    const vanillaValue = makeUniqueId({ value: "42", packName: "data__.pack" });
    const modValue = makeUniqueId({ value: "42", packName: "mod_a.pack" });
    const coexistence = makeUniqueIdsCollision({
      firstPackName: "data__.pack",
      secondPackName: "mod_a.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: vanillaValue,
      valueTwo: modValue,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: {
        "data__.pack": [coexistence],
        "mod_a.pack": [coexistence],
      },
    };

    const result = partitionVanillaCoexistence(input, new Set(["data__.pack"]));

    expect(result.uniqueIdsCollisions["data__.pack"]).toEqual([]);
    expect(result.uniqueIdsCollisions["mod_a.pack"]).toEqual([]);
    expect(result.suppressedVanillaCoexistence?.uniqueIdsCollisions["data__.pack"]).toEqual([coexistence]);
    expect(result.suppressedVanillaCoexistence?.uniqueIdsCollisions["mod_a.pack"]).toEqual([coexistence]);
  });

  it("suppresses uniqueIds collisions where the second pack is vanilla", () => {
    const modValue = makeUniqueId({ value: "42", packName: "mod_a.pack" });
    const vanillaValue = makeUniqueId({ value: "42", packName: "data__.pack" });
    const coexistence = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "data__.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: modValue,
      valueTwo: vanillaValue,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: {
        "mod_a.pack": [coexistence],
        "data__.pack": [coexistence],
      },
    };

    const result = partitionVanillaCoexistence(input, new Set(["data__.pack"]));

    expect(result.uniqueIdsCollisions["mod_a.pack"]).toEqual([]);
    expect(result.suppressedVanillaCoexistence?.uniqueIdsCollisions["mod_a.pack"]).toEqual([coexistence]);
  });

  it("keeps mod-vs-mod uniqueIds collisions untouched", () => {
    const valA = makeUniqueId({ value: "42", packName: "mod_a.pack" });
    const valB = makeUniqueId({ value: "42", packName: "mod_b.pack" });
    const modConflict = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: valA,
      valueTwo: valB,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: {
        "mod_a.pack": [modConflict],
        "mod_b.pack": [modConflict],
      },
    };

    const result = partitionVanillaCoexistence(
      input,
      new Set(["data__.pack", "data_dlc01.pack"])
    );

    expect(result.uniqueIdsCollisions["mod_a.pack"]).toEqual([modConflict]);
    expect(result.uniqueIdsCollisions["mod_b.pack"]).toEqual([modConflict]);
    expect(result.suppressedVanillaCoexistence?.uniqueIdsCollisions).toEqual({});
  });

  it("suppresses listener collisions where one side is a DLC pack", () => {
    const dlcListener = makeListener({ value: "Foo", packName: "data_dlc01.pack" });
    const modListener = makeListener({ value: "Foo", packName: "mod_a.pack" });
    const coexistence = makeScriptListenerCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "data_dlc01.pack",
      value: modListener,
      valueTwo: dlcListener,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      scriptListenerCollisions: {
        "mod_a.pack": [coexistence],
        "data_dlc01.pack": [coexistence],
      },
    };

    const result = partitionVanillaCoexistence(input, new Set(["data_dlc01.pack"]));

    expect(result.scriptListenerCollisions["mod_a.pack"]).toEqual([]);
    expect(result.scriptListenerCollisions["data_dlc01.pack"]).toEqual([]);
    expect(result.suppressedVanillaCoexistence?.scriptListenerCollisions["mod_a.pack"]).toEqual([coexistence]);
  });

  it("keeps mod-vs-mod listener collisions untouched", () => {
    const aListener = makeListener({ value: "Foo", packName: "mod_a.pack" });
    const bListener = makeListener({ value: "Foo", packName: "mod_b.pack" });
    const modConflict = makeScriptListenerCollision({
      firstPackName: "mod_a.pack",
      secondPackName: "mod_b.pack",
      value: aListener,
      valueTwo: bListener,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      scriptListenerCollisions: {
        "mod_a.pack": [modConflict],
        "mod_b.pack": [modConflict],
      },
    };

    const result = partitionVanillaCoexistence(input, new Set(["data__.pack"]));

    expect(result.scriptListenerCollisions["mod_a.pack"]).toEqual([modConflict]);
    expect(result.scriptListenerCollisions["mod_b.pack"]).toEqual([modConflict]);
    expect(result.suppressedVanillaCoexistence?.scriptListenerCollisions).toEqual({});
  });

  it("returns an empty sidecar shape when nothing crosses vanilla", () => {
    const result = partitionVanillaCoexistence(emptyCollisions(), new Set(["data__.pack"]));
    expect(result.suppressedVanillaCoexistence).toEqual({
      uniqueIdsCollisions: {},
      scriptListenerCollisions: {},
    });
  });

  it("does not mutate the input collisions object", () => {
    const vanillaValue = makeUniqueId({ value: "42", packName: "data__.pack" });
    const modValue = makeUniqueId({ value: "42", packName: "mod_a.pack" });
    const coexistence = makeUniqueIdsCollision({
      firstPackName: "data__.pack",
      secondPackName: "mod_a.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: vanillaValue,
      valueTwo: modValue,
    });
    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: { "mod_a.pack": [coexistence] },
    };

    partitionVanillaCoexistence(input, new Set(["data__.pack"]));

    expect(input.uniqueIdsCollisions["mod_a.pack"]).toEqual([coexistence]);
    expect(input.suppressedVanillaCoexistence).toBeUndefined();
  });

  it("does not confuse an intra-pack collision with vanilla coexistence when the pack is not vanilla", () => {
    const v = makeUniqueId({ value: "42", packName: "mod_a.pack" });
    const vTwo = makeUniqueId({ value: "42", packName: "mod_a.pack", tableRow: ["42", "dup"] });
    const intraCollision = makeUniqueIdsCollision({
      firstPackName: "mod_a.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: v,
      valueTwo: vTwo,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: { "mod_a.pack": [intraCollision] },
    };

    const result = partitionVanillaCoexistence(input, new Set(["data__.pack"]));

    expect(result.uniqueIdsCollisions["mod_a.pack"]).toEqual([intraCollision]);
    expect(result.suppressedVanillaCoexistence?.uniqueIdsCollisions).toEqual({});
  });
});
