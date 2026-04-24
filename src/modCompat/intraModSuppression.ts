import {
  DBFileName,
  FileToFileReference,
  Pack,
  PackCollisions,
  PackName,
  ScriptListenerCollision,
  SuppressedIntraModFindings,
  UniqueIdsCollision,
} from "../packFileTypes";

/**
 * Normalizes a packed-file reference path the same way appendToFileToFileRegistry does,
 * so same-pack lookups match regardless of slash direction or casing.
 */
const normalizeReference = (value: string): string => value.replaceAll("/", "\\").toLowerCase();

/**
 * A collision is intra-pack (i.e. noise inside one mod) when it has no second pack,
 * or when the two recorded packs are the same file.
 */
const isIntraPackCollision = (c: { firstPackName: string; secondPackName?: string }): boolean =>
  c.secondPackName === undefined || c.secondPackName === c.firstPackName;

/**
 * Builds a lookup of pack name → set of normalized packed-file names, so that
 * "does this pack contain this file?" becomes a Set.has() check (defense-in-depth
 * against a potential sort-order bug in the binary-search path used at ingestion).
 */
const buildPackFileIndex = (packsData: Pack[]): Map<PackName, Set<string>> => {
  const index = new Map<PackName, Set<string>>();
  for (const pack of packsData) {
    const set = new Set<string>();
    for (const packedFile of pack.packedFiles) {
      set.add(normalizeReference(packedFile.name));
    }
    index.set(pack.name, set);
  }
  return index;
};

/**
 * Partitions "intra-mod" findings out of cross-pack ones so that the default view
 * stays focused on real conflicts between mods. Nothing is dropped — suppressed
 * entries land in `suppressedIntraMod` so a UI can still surface them on demand.
 *
 * Pure and additive: returns a new PackCollisions with filtered fields plus the
 * sidecar; the input object is not mutated.
 */
export function partitionIntraModFindings(
  packCollisions: PackCollisions,
  packsData: Pack[]
): PackCollisions {
  const packFileIndex = buildPackFileIndex(packsData);

  const suppressedScriptListenerCollisions: Record<PackName, ScriptListenerCollision[]> = {};
  const filteredScriptListenerCollisions: Record<PackName, ScriptListenerCollision[]> = {};
  for (const [packName, collisions] of Object.entries(packCollisions.scriptListenerCollisions)) {
    const kept: ScriptListenerCollision[] = [];
    const suppressed: ScriptListenerCollision[] = [];
    for (const collision of collisions) {
      if (isIntraPackCollision(collision)) {
        suppressed.push(collision);
      } else {
        kept.push(collision);
      }
    }
    filteredScriptListenerCollisions[packName] = kept;
    if (suppressed.length > 0) {
      suppressedScriptListenerCollisions[packName] = suppressed;
    }
  }

  const suppressedUniqueIdsCollisions: Record<PackName, UniqueIdsCollision[]> = {};
  const filteredUniqueIdsCollisions: Record<PackName, UniqueIdsCollision[]> = {};
  for (const [packName, collisions] of Object.entries(packCollisions.uniqueIdsCollisions)) {
    const kept: UniqueIdsCollision[] = [];
    const suppressed: UniqueIdsCollision[] = [];
    for (const collision of collisions) {
      if (isIntraPackCollision(collision)) {
        suppressed.push(collision);
      } else {
        kept.push(collision);
      }
    }
    filteredUniqueIdsCollisions[packName] = kept;
    if (suppressed.length > 0) {
      suppressedUniqueIdsCollisions[packName] = suppressed;
    }
  }

  const suppressedMissingFileRefs: Record<PackName, Record<DBFileName, FileToFileReference[]>> = {};
  const filteredMissingFileRefs: Record<PackName, Record<DBFileName, FileToFileReference[]>> = {};
  for (const [packName, filesByName] of Object.entries(packCollisions.missingFileRefs)) {
    const ownFiles = packFileIndex.get(packName);
    const keptForPack: Record<DBFileName, FileToFileReference[]> = {};
    const suppressedForPack: Record<DBFileName, FileToFileReference[]> = {};
    for (const [fileName, refs] of Object.entries(filesByName)) {
      const kept: FileToFileReference[] = [];
      const suppressed: FileToFileReference[] = [];
      for (const ref of refs) {
        const normalized = normalizeReference(ref.reference);
        if (ownFiles && ownFiles.has(normalized)) {
          suppressed.push(ref);
        } else {
          kept.push(ref);
        }
      }
      if (kept.length > 0) {
        keptForPack[fileName] = kept;
      }
      if (suppressed.length > 0) {
        suppressedForPack[fileName] = suppressed;
      }
    }
    filteredMissingFileRefs[packName] = keptForPack;
    if (Object.keys(suppressedForPack).length > 0) {
      suppressedMissingFileRefs[packName] = suppressedForPack;
    }
  }

  const suppressedIntraMod: SuppressedIntraModFindings = {
    scriptListenerCollisions: suppressedScriptListenerCollisions,
    uniqueIdsCollisions: suppressedUniqueIdsCollisions,
    missingFileRefs: suppressedMissingFileRefs,
  };

  return {
    ...packCollisions,
    scriptListenerCollisions: filteredScriptListenerCollisions,
    uniqueIdsCollisions: filteredUniqueIdsCollisions,
    missingFileRefs: filteredMissingFileRefs,
    suppressedIntraMod,
  };
}
