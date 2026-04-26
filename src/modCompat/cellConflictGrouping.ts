import { CellConflict, PackName } from "../packFileTypes";

/**
 * Phase 4e — UI grouping helpers for the Cell Conflicts tab.
 *
 * `findColumnLevelDiffs` produces a flat list ordered by detector traversal,
 * which is fine for severity ranking but useless for human inspection. The
 * tab needs the same three-level "pack → pack → table" tree the existing
 * Tables tab uses, so each header collapses related rows under it.
 *
 * Kept in a tiny pure module rather than inlining (as the older detectors
 * did) so the shape is unit-testable in isolation without spinning up the
 * 1.6k-line CompatScreen render tree.
 */

export type GroupedCellConflicts = Record<
  PackName,
  Record<PackName, Record<string, CellConflict[]>>
>;

/**
 * Three-level grouping: firstPackName → secondPackName → tableName → list.
 *
 * Conflicts arrive in canonical order (firstPackName < secondPackName) from
 * the detector, so the buckets line up with the rest of the report. Insertion
 * order of the maps is preserved by Object property order, but the renderer
 * still sorts each level by load order — we don't bake that policy in here.
 */
export function groupCellConflictsByPackPair(conflicts: CellConflict[]): GroupedCellConflicts {
  const grouped: GroupedCellConflicts = {};
  for (const c of conflicts) {
    const byFirst = grouped[c.firstPackName] ?? (grouped[c.firstPackName] = {});
    const bySecond = byFirst[c.secondPackName] ?? (byFirst[c.secondPackName] = {});
    const list = bySecond[c.tableName] ?? (bySecond[c.tableName] = []);
    list.push(c);
  }
  return grouped;
}

/**
 * Drop branches whose first OR second pack isn't in `enabledOrVanillaPackNames`.
 *
 * Mirrors the `useEnabledModsOnly` filter the other tabs apply: when the user
 * ticks the checkbox, both endpoints of a finding must come from the active
 * load order or the vanilla packs the suppression pass already considered.
 *
 * Returns a NEW grouped object — the input is never mutated, so the panel
 * can recompute safely on every render.
 */
export function filterGroupedCellConflictsByEnabledMods(
  grouped: GroupedCellConflicts,
  isPackVisible: (packName: PackName) => boolean
): GroupedCellConflicts {
  const out: GroupedCellConflicts = {};
  for (const [firstPackName, byFirst] of Object.entries(grouped)) {
    if (!isPackVisible(firstPackName)) continue;
    let firstBucket: Record<PackName, Record<string, CellConflict[]>> | undefined;
    for (const [secondPackName, bySecond] of Object.entries(byFirst)) {
      if (!isPackVisible(secondPackName)) continue;
      // Shallow-copy the inner table → conflicts map so the caller can
      // freely mutate `out` without leaking back into the source.
      const tableCopy: Record<string, CellConflict[]> = {};
      for (const [tableName, list] of Object.entries(bySecond)) {
        tableCopy[tableName] = list;
      }
      if (Object.keys(tableCopy).length === 0) continue;
      firstBucket = firstBucket ?? {};
      firstBucket[secondPackName] = tableCopy;
    }
    if (firstBucket) out[firstPackName] = firstBucket;
  }
  return out;
}

/** Total cell conflicts across every level of the tree. */
export function countCellConflicts(grouped: GroupedCellConflicts): number {
  let total = 0;
  for (const byFirst of Object.values(grouped)) {
    for (const bySecond of Object.values(byFirst)) {
      for (const list of Object.values(bySecond)) {
        total += list.length;
      }
    }
  }
  return total;
}
