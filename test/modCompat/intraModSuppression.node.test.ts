import { describe, expect, it } from "vitest";

import { partitionIntraModFindings } from "../../src/modCompat/intraModSuppression";
import {
  FileToFileReference,
  Pack,
  PackCollisions,
  PackedFile,
  ScriptListener,
  ScriptListenerCollision,
  UniqueId,
  UniqueIdsCollision,
} from "../../src/packFileTypes";

const emptyHeader = {
  header: Buffer.alloc(0),
  byteMask: 0,
  refFileCount: 0,
  pack_file_index_size: 0,
  pack_file_count: 0,
  header_buffer: Buffer.alloc(0),
};

const makePack = (name: string, packedFileNames: string[] = []): Pack => ({
  name,
  path: `/mods/${name}`,
  packedFiles: packedFileNames.map(
    (fileName): PackedFile => ({
      name: fileName,
      file_size: 0,
      start_pos: 0,
    })
  ),
  packHeader: emptyHeader,
  lastChangedLocal: 0,
  size: 0,
  readTables: "all",
});

const makeListener = (overrides: Partial<ScriptListener> & Pick<ScriptListener, "value" | "packName">): ScriptListener => ({
  packFileName: "script.lua",
  position: 0,
  ...overrides,
});

const makeScriptListenerCollision = (
  overrides: Partial<ScriptListenerCollision> & Pick<ScriptListenerCollision, "firstPackName" | "value" | "valueTwo">
): ScriptListenerCollision => ({
  packFileName: "script.lua",
  ...overrides,
});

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

const emptyCollisions = (): PackCollisions => ({
  packFileCollisions: [],
  packTableCollisions: [],
  missingTableReferences: {},
  uniqueIdsCollisions: {},
  scriptListenerCollisions: {},
  packFileAnalysisErrors: {},
  missingFileRefs: {},
});

describe("partitionIntraModFindings", () => {
  it("suppresses script listener collisions with no second pack", () => {
    const listener = makeListener({ value: "Foo", packName: "a.pack" });
    const listenerTwo = makeListener({ value: "Foo", packName: "a.pack", position: 42 });
    const intraCollision = makeScriptListenerCollision({
      firstPackName: "a.pack",
      value: listener,
      valueTwo: listenerTwo,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      scriptListenerCollisions: { "a.pack": [intraCollision] },
    };

    const result = partitionIntraModFindings(input, [makePack("a.pack")]);

    expect(result.scriptListenerCollisions["a.pack"]).toEqual([]);
    expect(result.suppressedIntraMod?.scriptListenerCollisions["a.pack"]).toEqual([intraCollision]);
  });

  it("suppresses script listener collisions where firstPackName === secondPackName", () => {
    const listener = makeListener({ value: "Foo", packName: "a.pack" });
    const listenerTwo = makeListener({ value: "Foo", packName: "a.pack", position: 99 });
    const selfCollision = makeScriptListenerCollision({
      firstPackName: "a.pack",
      secondPackName: "a.pack",
      value: listener,
      valueTwo: listenerTwo,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      scriptListenerCollisions: { "a.pack": [selfCollision] },
    };

    const result = partitionIntraModFindings(input, [makePack("a.pack")]);

    expect(result.scriptListenerCollisions["a.pack"]).toEqual([]);
    expect(result.suppressedIntraMod?.scriptListenerCollisions["a.pack"]).toEqual([selfCollision]);
  });

  it("keeps cross-pack script listener collisions in both pack bins", () => {
    const listenerA = makeListener({ value: "Shared", packName: "a.pack" });
    const listenerB = makeListener({ value: "Shared", packName: "b.pack" });
    const crossCollision = makeScriptListenerCollision({
      firstPackName: "a.pack",
      secondPackName: "b.pack",
      value: listenerA,
      valueTwo: listenerB,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      scriptListenerCollisions: {
        "a.pack": [crossCollision],
        "b.pack": [crossCollision],
      },
    };

    const result = partitionIntraModFindings(input, [makePack("a.pack"), makePack("b.pack")]);

    expect(result.scriptListenerCollisions["a.pack"]).toEqual([crossCollision]);
    expect(result.scriptListenerCollisions["b.pack"]).toEqual([crossCollision]);
    expect(result.suppressedIntraMod?.scriptListenerCollisions).toEqual({});
  });

  it("suppresses intra-pack unique ID collisions", () => {
    const v = makeUniqueId({ value: "42", packName: "a.pack" });
    const vTwo = makeUniqueId({ value: "42", packName: "a.pack", tableRow: ["42", "dup"] });
    const intraCollision = makeUniqueIdsCollision({
      firstPackName: "a.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: v,
      valueTwo: vTwo,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: { "a.pack": [intraCollision] },
    };

    const result = partitionIntraModFindings(input, [makePack("a.pack")]);

    expect(result.uniqueIdsCollisions["a.pack"]).toEqual([]);
    expect(result.suppressedIntraMod?.uniqueIdsCollisions["a.pack"]).toEqual([intraCollision]);
  });

  it("keeps cross-pack unique ID collisions in both bins", () => {
    const vA = makeUniqueId({ value: "42", packName: "a.pack" });
    const vB = makeUniqueId({ value: "42", packName: "b.pack" });
    const crossCollision = makeUniqueIdsCollision({
      firstPackName: "a.pack",
      secondPackName: "b.pack",
      tableName: "units_tables",
      fieldName: "id",
      value: vA,
      valueTwo: vB,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      uniqueIdsCollisions: {
        "a.pack": [crossCollision],
        "b.pack": [crossCollision],
      },
    };

    const result = partitionIntraModFindings(input, [makePack("a.pack"), makePack("b.pack")]);

    expect(result.uniqueIdsCollisions["a.pack"]).toEqual([crossCollision]);
    expect(result.uniqueIdsCollisions["b.pack"]).toEqual([crossCollision]);
    expect(result.suppressedIntraMod?.uniqueIdsCollisions).toEqual({});
  });

  it("suppresses missing file refs whose target is in the same pack (case- and slash-insensitive)", () => {
    const pack = makePack("a.pack", ["UI/Skins/shared.png", "text/variantmesh.xml"]);
    const sameSlashCaseRef: FileToFileReference = {
      reference: "ui/skins/shared.png",
      packName: "a.pack",
      packFileName: "text/variantmesh.xml",
    };
    const forwardSlashRef: FileToFileReference = {
      reference: "ui/skins/shared.png",
      packName: "a.pack",
      packFileName: "text/variantmesh.xml",
    };
    const missingRef: FileToFileReference = {
      reference: "ui/skins/not_here.png",
      packName: "a.pack",
      packFileName: "text/variantmesh.xml",
    };

    const input: PackCollisions = {
      ...emptyCollisions(),
      missingFileRefs: {
        "a.pack": {
          "text/variantmesh.xml": [sameSlashCaseRef, forwardSlashRef, missingRef],
        },
      },
    };

    const result = partitionIntraModFindings(input, [pack]);

    expect(result.missingFileRefs["a.pack"]["text/variantmesh.xml"]).toEqual([missingRef]);
    expect(result.suppressedIntraMod?.missingFileRefs["a.pack"]["text/variantmesh.xml"]).toEqual([
      sameSlashCaseRef,
      forwardSlashRef,
    ]);
  });

  it("keeps cross-pack missing file refs untouched", () => {
    const packA = makePack("a.pack", ["text/variantmesh.xml"]);
    const packB = makePack("b.pack", ["ui/skins/in_b.png"]);
    const crossRef: FileToFileReference = {
      reference: "ui/skins/in_b.png",
      packName: "a.pack",
      packFileName: "text/variantmesh.xml",
    };

    const input: PackCollisions = {
      ...emptyCollisions(),
      missingFileRefs: {
        "a.pack": {
          "text/variantmesh.xml": [crossRef],
        },
      },
    };

    const result = partitionIntraModFindings(input, [packA, packB]);

    expect(result.missingFileRefs["a.pack"]["text/variantmesh.xml"]).toEqual([crossRef]);
    expect(result.suppressedIntraMod?.missingFileRefs).toEqual({});
  });

  it("returns an empty suppressedIntraMod when nothing is intra-pack", () => {
    const result = partitionIntraModFindings(emptyCollisions(), []);
    expect(result.suppressedIntraMod).toEqual({
      scriptListenerCollisions: {},
      uniqueIdsCollisions: {},
      missingFileRefs: {},
    });
  });

  it("does not mutate the input collisions object", () => {
    const listener = makeListener({ value: "Foo", packName: "a.pack" });
    const listenerTwo = makeListener({ value: "Foo", packName: "a.pack", position: 1 });
    const intra = makeScriptListenerCollision({
      firstPackName: "a.pack",
      value: listener,
      valueTwo: listenerTwo,
    });

    const input: PackCollisions = {
      ...emptyCollisions(),
      scriptListenerCollisions: { "a.pack": [intra] },
    };

    partitionIntraModFindings(input, [makePack("a.pack")]);

    expect(input.scriptListenerCollisions["a.pack"]).toEqual([intra]);
    expect(input.suppressedIntraMod).toBeUndefined();
  });
});
