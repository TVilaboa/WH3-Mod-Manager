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
   * vanilla packs. Presence-only fidelity (PLAN §10 Phase 2). Driven by
   * `gameToReferences` so the missing-ref / vanilla-coexistence detectors
   * see exactly the same key surface area they did in v1.
   */
  knownTableKeys: Record<string, string[]>;
  /**
   * Phase 4 (baseline v2): tableName → primaryKeyValue → columnName → value.
   *
   * Populated for every single-key DB table encountered in vanilla packs
   * (broader scope than `knownTableKeys`, which only covers referenceable
   * tables). The column-level diff classifier consumes this to upgrade
   * "no-baseline" cell conflicts into "one-keeps-vanilla" / "both-diverge"
   * / "both-equal-vanilla-but-redundant".
   *
   * Empty stringified values are dropped on the way in (matching the v1
   * `knownTableKeys` convention) — callers treat "absent" and "empty" as
   * the same thing, which they are post-`resolveKeyValue`.
   */
  vanillaCellValues: Record<string, Record<string, Record<string, string>>>;
}

export interface VanillaBaseline {
  knownTableKeys: Map<string, Set<string>>;
  /**
   * Reference to `payload.vanillaCellValues`. We don't materialize into
   * Maps because the lookup pattern is `record[t]?.[pk]?.[col]` and that
   * works equally well on plain Records — saves the per-launch
   * Map-conversion walk over millions of cells.
   */
  vanillaCellValues: Record<string, Record<string, Record<string, string>>>;
}

/**
 * Bumped to 2 for Phase 4: payload now carries `vanillaCellValues`.
 * Existing v1 caches are rejected at load time and rebuilt on the next
 * launch — that's the migration. No on-disk schema migration is needed
 * because the cache is fully regeneratable from the vanilla packs.
 */
export const VANILLA_BASELINE_CACHE_VERSION = 2;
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
  // v1 surface: presence-only key set, scoped to gameToReferences.
  const knownKeyAccumulator: Record<string, Set<string>> = {};
  // v2 surface: column values for every single-key table we encounter.
  // Broader scope than v1 — the column-diff consumer needs vanilla values
  // for any single-key table mods can collide on, not just those reachable
  // through gameToReferences.
  const cellValueAccumulator: Record<string, Record<string, Record<string, string>>> = {};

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

      // v1 — known keys for referenceable tables.
      const keyFieldNames = tablesToKeyFieldNames[dbName];
      const trackKnownKeys = !!keyFieldNames && keyFieldNames.length > 0;

      // v2 — single-key tables only. The column-diff detector (and
      // packTableCollisions upstream of it) skips multi-key tables, so
      // recording them here would be wasted space. Identifying the PK
      // field once per packFile is cheap.
      const keyFields = dbVersion.fields.filter((f) => f.is_key);
      const singleKeyField = keyFields.length === 1 ? keyFields[0] : undefined;
      const singleKeyIdx = singleKeyField
        ? dbVersion.fields.findIndex((f) => f === singleKeyField)
        : -1;

      for (let r = 0; r < chunkedRows.length; r++) {
        const row = chunkedRows[r];

        // v2 PK lookup once per row, before column walk.
        let pkResolved: string | undefined;
        if (singleKeyField && singleKeyIdx >= 0) {
          const pkCell = row[singleKeyIdx];
          if (pkCell) {
            try {
              pkResolved = resolveKeyValue(singleKeyField.field_type, pkCell.fields);
            } catch {
              pkResolved = undefined;
            }
            if (pkResolved === "") pkResolved = undefined;
          }
        }

        for (let j = 0; j < row.length; j++) {
          const dbField = dbVersion.fields[j];
          if (!dbField) continue;

          let resolved: string | undefined;
          const resolveOnce = () => {
            if (resolved !== undefined) return resolved;
            try {
              resolved = resolveKeyValue(dbField.field_type, row[j].fields);
            } catch {
              resolved = "";
            }
            return resolved;
          };

          // v1 path — referenceable key fields only.
          if (trackKnownKeys && keyFieldNames!.includes(dbField.name)) {
            const v = resolveOnce();
            if (v !== "") {
              knownKeyAccumulator[dbName] = knownKeyAccumulator[dbName] || new Set<string>();
              knownKeyAccumulator[dbName].add(v);
            }
          }

          // v2 path — every non-key column on a single-key table. The
          // PK column itself is already tracked by `knownTableKeys`
          // (when applicable), and packCellConflicts dedupes by column
          // name, so re-storing the PK on the per-cell record would
          // just bloat the cache.
          if (pkResolved !== undefined && !dbField.is_key) {
            const v = resolveOnce();
            if (v !== "") {
              cellValueAccumulator[dbName] = cellValueAccumulator[dbName] || {};
              cellValueAccumulator[dbName][pkResolved] =
                cellValueAccumulator[dbName][pkResolved] || {};
              // Last-write-wins on duplicate (table, pk, col) within a
              // pack — shouldn't happen for sane vanilla data.
              cellValueAccumulator[dbName][pkResolved][dbField.name] = v;
            }
          }
        }
      }
    }
  }

  if (onProgress) onProgress(vanillaPacks.length, vanillaPacks.length, "");

  const knownTableKeys: Record<string, string[]> = {};
  for (const [tableName, keys] of Object.entries(knownKeyAccumulator)) {
    knownTableKeys[tableName] = [...keys].sort();
  }

  return {
    version: VANILLA_BASELINE_CACHE_VERSION,
    game,
    vanillaPackSignatures: sortSignatures(vanillaPackSignatures),
    knownTableKeys,
    vanillaCellValues: cellValueAccumulator,
  };
}

export function materializeBaseline(payload: VanillaBaselinePayload): VanillaBaseline {
  const knownTableKeys = new Map<string, Set<string>>();
  for (const [tableName, keys] of Object.entries(payload.knownTableKeys)) {
    knownTableKeys.set(tableName, new Set(keys));
  }
  return {
    knownTableKeys,
    // payload.vanillaCellValues is plain JSON; pass it through. Older v1
    // payloads (rejected at load) wouldn't have this field — guard so
    // any in-memory v1→v2 transition path stays consistent.
    vanillaCellValues: payload.vanillaCellValues ?? {},
  };
}

/**
 * Fast (table, primaryKey, column) lookup for the column-diff classifier.
 * Returns `undefined` when any layer is missing (no entry in baseline).
 * Empty stringified values were dropped at extraction time, so a defined
 * return is always non-empty.
 */
export function lookupVanillaCellValue(
  baseline: VanillaBaseline,
  tableName: string,
  primaryKeyValue: string,
  columnName: string
): string | undefined {
  const tableMap = baseline.vanillaCellValues[tableName];
  if (!tableMap) return undefined;
  const rowMap = tableMap[primaryKeyValue];
  if (!rowMap) return undefined;
  return rowMap[columnName];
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
