import { compress as zstdCompress, decompress as zstdDecompress } from "@mongodb-js/zstd";
import * as fs from "fs";
import * as nodePath from "path";

import { chunkSchemaIntoRows, getDBVersionByTableName, resolveKeyValue } from "../packFileSerializer";
import { gameToReferences } from "../schema";
import { SupportedGames } from "../supportedGames";
import { getDBName } from "../utility/packFileHelpers";
import { Pack } from "../packFileTypes";

export interface VanillaPackSignature {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface VanillaBaselinePayload {
  version: number;
  game: SupportedGames;
  /** Sorted by path so equality checks are stable. */
  vanillaPackSignatures: VanillaPackSignature[];
  /**
   * tableName → sorted list of all PK-field key values observed across
   * vanilla packs. Presence-only fidelity (PLAN §10 Phase 2). A later
   * baseline v2 (Phase 4) will layer column values on top of this.
   */
  knownTableKeys: Record<string, string[]>;
}

export interface VanillaBaseline {
  knownTableKeys: Map<string, Set<string>>;
}

export const VANILLA_BASELINE_CACHE_VERSION = 1;
export const VANILLA_BASELINE_CACHE_FILE = "vanilla-conflict-analyzer-baseline.bin";

export const vanillaPackSignatureFromStat = (
  packPath: string,
  stat: Pick<fs.Stats, "size" | "mtimeMs">
): VanillaPackSignature => ({
  path: packPath,
  size: stat.size,
  mtimeMs: stat.mtimeMs,
});

const sortSignatures = (sigs: VanillaPackSignature[]): VanillaPackSignature[] =>
  [...sigs].sort((a, b) => a.path.localeCompare(b.path));

export const signaturesMatch = (
  a: VanillaPackSignature[],
  b: VanillaPackSignature[]
): boolean => {
  if (a.length !== b.length) return false;
  const sortedA = sortSignatures(a);
  const sortedB = sortSignatures(b);
  for (let i = 0; i < sortedA.length; i++) {
    if (
      sortedA[i].path !== sortedB[i].path ||
      sortedA[i].size !== sortedB[i].size ||
      sortedA[i].mtimeMs !== sortedB[i].mtimeMs
    ) {
      return false;
    }
  }
  return true;
};

/**
 * Extracts a presence-only baseline from vanilla packs whose tables have
 * already been parsed. Pure with respect to filesystem: reads nothing.
 *
 * onProgress, when provided, is called before each pack (current, total,
 * packName) and once more with (total, total, "") after the loop exits,
 * so callers can drive a UI progress indicator.
 */
export function extractVanillaBaselinePayload(
  vanillaPacks: Pack[],
  game: SupportedGames,
  vanillaPackSignatures: VanillaPackSignature[],
  onProgress?: (current: number, total: number, packName: string) => void
): VanillaBaselinePayload {
  const tablesToKeyFieldNames = gameToReferences[game] || {};
  const accumulator: Record<string, Set<string>> = {};

  for (let i = 0; i < vanillaPacks.length; i++) {
    const pack = vanillaPacks[i];
    if (onProgress) onProgress(i, vanillaPacks.length, pack.name);

    for (const packFile of pack.packedFiles) {
      if (!packFile.schemaFields) continue;

      let dbName: string | undefined;
      try {
        dbName = getDBName(packFile);
      } catch {
        continue;
      }
      if (!dbName) continue;

      const keyFieldNames = tablesToKeyFieldNames[dbName];
      if (!keyFieldNames || keyFieldNames.length === 0) continue;

      let dbVersion;
      try {
        dbVersion = getDBVersionByTableName(packFile, dbName);
      } catch {
        continue;
      }
      if (!dbVersion) continue;

      let chunkedRows;
      try {
        chunkedRows = chunkSchemaIntoRows(packFile.schemaFields, dbVersion);
      } catch {
        continue;
      }

      for (let r = 0; r < chunkedRows.length; r++) {
        for (let j = 0; j < chunkedRows[r].length; j++) {
          const dbField = dbVersion.fields[j];
          if (!dbField) continue;
          if (!keyFieldNames.includes(dbField.name)) continue;
          let resolved: string;
          try {
            resolved = resolveKeyValue(dbField.field_type, chunkedRows[r][j].fields);
          } catch {
            continue;
          }
          if (resolved === "") continue;
          accumulator[dbName] = accumulator[dbName] || new Set<string>();
          accumulator[dbName].add(resolved);
        }
      }
    }
  }

  if (onProgress) onProgress(vanillaPacks.length, vanillaPacks.length, "");

  const knownTableKeys: Record<string, string[]> = {};
  for (const [tableName, keys] of Object.entries(accumulator)) {
    knownTableKeys[tableName] = [...keys].sort();
  }

  return {
    version: VANILLA_BASELINE_CACHE_VERSION,
    game,
    vanillaPackSignatures: sortSignatures(vanillaPackSignatures),
    knownTableKeys,
  };
}

export function materializeBaseline(payload: VanillaBaselinePayload): VanillaBaseline {
  const knownTableKeys = new Map<string, Set<string>>();
  for (const [tableName, keys] of Object.entries(payload.knownTableKeys)) {
    knownTableKeys.set(tableName, new Set(keys));
  }
  return { knownTableKeys };
}

/**
 * Reads, decompresses, and validates the cached baseline. Returns null when
 * any of: file missing, decompress fails, JSON parse fails, version drift,
 * game mismatch, or vanilla pack signatures don't match what's on disk.
 * Never throws.
 */
export async function loadCachedBaseline({
  userDataPath,
  game,
  currentVanillaSignatures,
}: {
  userDataPath: string;
  game: SupportedGames;
  currentVanillaSignatures: VanillaPackSignature[];
}): Promise<VanillaBaselinePayload | null> {
  try {
    const cacheFilePath = nodePath.join(userDataPath, VANILLA_BASELINE_CACHE_FILE);
    const compressed = await fs.promises.readFile(cacheFilePath);
    const json = await zstdDecompress(compressed);
    const payload = JSON.parse(json.toString("utf8")) as VanillaBaselinePayload;

    if (payload.version !== VANILLA_BASELINE_CACHE_VERSION) return null;
    if (payload.game !== game) return null;
    if (!signaturesMatch(payload.vanillaPackSignatures, currentVanillaSignatures)) return null;

    return payload;
  } catch {
    return null;
  }
}

/**
 * Writes the baseline, zstd-compressed, to userData. Never throws — save
 * failures log and move on (the next run will simply rebuild).
 */
export async function saveCachedBaseline({
  userDataPath,
  payload,
}: {
  userDataPath: string;
  payload: VanillaBaselinePayload;
}): Promise<void> {
  try {
    const cacheFilePath = nodePath.join(userDataPath, VANILLA_BASELINE_CACHE_FILE);
    const json = Buffer.from(JSON.stringify(payload), "utf8");
    const compressed = await zstdCompress(json, 1);
    await fs.promises.writeFile(cacheFilePath, compressed);
  } catch (error) {
    console.error("Failed to save vanilla baseline cache:", error);
  }
}

/**
 * Top-level: try cache → build from parsed packs on miss → save → return
 * both the runtime view and a flag telling the caller whether a rebuild
 * happened (so it can, e.g., surface a "baseline rebuilt" toast).
 */
export async function getOrBuildVanillaBaseline({
  userDataPath,
  game,
  vanillaPacks,
  currentVanillaSignatures,
  onProgress,
}: {
  userDataPath: string;
  game: SupportedGames;
  vanillaPacks: Pack[];
  currentVanillaSignatures: VanillaPackSignature[];
  onProgress?: (current: number, total: number, packName: string) => void;
}): Promise<{ baseline: VanillaBaseline; payload: VanillaBaselinePayload; rebuilt: boolean }> {
  const cached = await loadCachedBaseline({ userDataPath, game, currentVanillaSignatures });
  if (cached) {
    return { baseline: materializeBaseline(cached), payload: cached, rebuilt: false };
  }

  const payload = extractVanillaBaselinePayload(
    vanillaPacks,
    game,
    currentVanillaSignatures,
    onProgress
  );
  await saveCachedBaseline({ userDataPath, payload });
  return { baseline: materializeBaseline(payload), payload, rebuilt: true };
}
