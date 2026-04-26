import {
  chunkSchemaIntoRows,
  getDBVersionByTableName,
  matchDBFileRegex,
  resolveKeyValue,
} from "../packFileSerializer";
import {
  CellConflict,
  DBField,
  DBVersion,
  Pack,
  PackTableCollision,
  PackedFile,
  SchemaField,
} from "../packFileTypes";
import { VanillaBaseline, lookupVanillaCellValue } from "./vanillaBaseline";

/**
 * Phase 4a column-level diff detector.
 *
 * `findPackTableCollisions` already tells us which pairs of packs overwrite the
 * same primary-key row in the same table. That's only enough to flag a *row*
 * collision; whether the two packs actually fight for the same cell or merely
 * coexist on different columns can only be answered by walking the row data.
 *
 * For every canonical (firstPackName < secondPackName) pair we:
 *   1. Locate both pack files by name (different versions are fine — we
 *      reconcile by column name, not column index).
 *   2. Chunk both into rows via the existing serializer helpers.
 *   3. Build PK→row maps so we don't rescan the table for each colliding key.
 *   4. For each colliding key, walk every non-key column the two schemas
 *      share, stringify both cells with `resolveKeyValue`, and emit a
 *      `CellConflict` whenever they differ.
 *
 * Phase 4a stamps every emission with `classification: "no-baseline"`. The
 * vanilla-aware Phase 4c will rerun classification once `vanillaValue` is
 * known, upgrading or demoting findings as appropriate. Severity assignment
 * lives in `severityRanker.ts` so this module stays a pure structural diff.
 *
 * The function is pure with respect to filesystem, side-effect free, and
 * never throws — failures in any of the parsing helpers cause the offending
 * pair (or row, or column) to be silently skipped.
 */
export function findColumnLevelDiffs(
  packs: Pack[],
  packTableCollisions: PackTableCollision[]
): CellConflict[] {
  if (packs.length === 0 || packTableCollisions.length === 0) return [];

  const packByName = new Map<string, Pack>();
  for (const p of packs) packByName.set(p.name, p);

  // The collision detector pushes each finding into BOTH directions; collapse
  // to the canonical (alphabetical) one so we don't process the same pair
  // twice. Group all colliding PKs for a (packA, packB, fileA, fileB) tuple
  // so the per-file row chunking happens exactly once.
  interface FilePairGroup {
    firstPackName: string;
    secondPackName: string;
    firstFileName: string;
    secondFileName: string;
    pkValues: Set<string>;
    /** PK field name as reported by the row-collision detector. */
    pkFieldName: string;
  }
  const groups = new Map<string, FilePairGroup>();

  for (const c of packTableCollisions) {
    if (c.firstPackName >= c.secondPackName) continue;
    const groupKey = `${c.firstPackName}|${c.secondPackName}|${c.fileName}|${c.secondFileName}`;
    let g = groups.get(groupKey);
    if (!g) {
      g = {
        firstPackName: c.firstPackName,
        secondPackName: c.secondPackName,
        firstFileName: c.fileName,
        secondFileName: c.secondFileName,
        pkValues: new Set<string>(),
        pkFieldName: c.key,
      };
      groups.set(groupKey, g);
    }
    g.pkValues.add(c.value);
  }

  const cellConflicts: CellConflict[] = [];

  for (const g of groups.values()) {
    const firstPack = packByName.get(g.firstPackName);
    const secondPack = packByName.get(g.secondPackName);
    if (!firstPack || !secondPack) continue;

    const firstFile = findPackedFile(firstPack, g.firstFileName);
    const secondFile = findPackedFile(secondPack, g.secondFileName);
    if (!firstFile?.schemaFields || !secondFile?.schemaFields) continue;

    const tableMatch = g.firstFileName.match(matchDBFileRegex);
    const tableName = tableMatch?.[1];
    if (!tableName) continue;

    let firstVer: DBVersion | undefined;
    let secondVer: DBVersion | undefined;
    try {
      firstVer = getDBVersionByTableName(firstFile, tableName);
      secondVer = getDBVersionByTableName(secondFile, tableName);
    } catch {
      continue;
    }
    if (!firstVer || !secondVer) continue;

    const firstPkIdx = firstVer.fields.findIndex((f) => f.is_key);
    const secondPkIdx = secondVer.fields.findIndex((f) => f.is_key);
    if (firstPkIdx < 0 || secondPkIdx < 0) continue;

    let firstRows: SchemaField[][];
    let secondRows: SchemaField[][];
    try {
      firstRows = chunkSchemaIntoRows(firstFile.schemaFields, firstVer);
      secondRows = chunkSchemaIntoRows(secondFile.schemaFields, secondVer);
    } catch {
      continue;
    }

    const firstByPk = indexByPrimaryKey(firstRows, firstVer, firstPkIdx);
    const secondByPk = indexByPrimaryKey(secondRows, secondVer, secondPkIdx);

    // Map second pack's columns by name so we tolerate schema-version drift
    // (added/reordered columns are skipped, present-in-both compared).
    const secondFieldByName = new Map<string, { idx: number; field: DBField }>();
    secondVer.fields.forEach((f, i) => secondFieldByName.set(f.name, { idx: i, field: f }));

    for (const pkValue of g.pkValues) {
      const firstRow = firstByPk.get(pkValue);
      const secondRow = secondByPk.get(pkValue);
      if (!firstRow || !secondRow) continue;

      for (let i = 0; i < firstVer.fields.length; i++) {
        const firstField = firstVer.fields[i];
        if (firstField.is_key) continue;

        const secondMeta = secondFieldByName.get(firstField.name);
        if (!secondMeta) continue;
        // A field-type drift across schema versions makes the cells
        // incomparable — `resolveKeyValue` would happily stringify both
        // sides under the wrong codec and produce a noise diff. Skip.
        if (secondMeta.field.field_type !== firstField.field_type) continue;

        const firstCell = firstRow[i];
        const secondCell = secondRow[secondMeta.idx];
        if (!firstCell || !secondCell) continue;

        let firstValue: string;
        let secondValue: string;
        try {
          firstValue = resolveKeyValue(firstField.field_type, firstCell.fields);
          secondValue = resolveKeyValue(secondMeta.field.field_type, secondCell.fields);
        } catch {
          continue;
        }
        if (firstValue === secondValue) continue;

        cellConflicts.push({
          firstPackName: g.firstPackName,
          secondPackName: g.secondPackName,
          tableName,
          fileName: g.firstFileName,
          secondFileName: g.secondFileName,
          primaryKeyField: g.pkFieldName,
          primaryKeyValue: pkValue,
          columnName: firstField.name,
          firstValue,
          secondValue,
          classification: "no-baseline",
        });
      }
    }
  }

  return cellConflicts;
}

function findPackedFile(pack: Pack, fileName: string): PackedFile | undefined {
  return pack.packedFiles.find((pf) => pf.name === fileName);
}

/**
 * Phase 4c — vanilla-aware classifier.
 *
 * Walks Phase 4a's structural cell conflicts, looks up the vanilla value
 * for each (table, pk, column) triple in the baseline, and assigns the
 * appropriate classification:
 *
 *   - vanilla absent          → "no-baseline"  (Medium per ranker)
 *   - first === vanilla       → "one-keeps-vanilla"  (High)
 *     (second is the divergent overwrite; first is restoring/preserving
 *      vanilla. Last-loaded wins, so what the user actually plays is
 *      the divergent value, but flagging this lets them see that one
 *      side intended a no-op.)
 *   - second === vanilla      → "one-keeps-vanilla"  (High)
 *     (mirror of above; first diverges.)
 *   - both differ from vanilla → "both-diverge"  (High)
 *     (a real fight — both packs intentionally edit, the engine just
 *      picks one based on load order.)
 *
 * Note: "both-equal-vanilla-but-redundant" is a *row-level* concept —
 * at the cell level, equal-to-each-other cells were never emitted as
 * conflicts in the first place (the column-diff detector skips matching
 * values). It exists in the type for a hypothetical future row-level
 * classifier; this function never produces it.
 *
 * Pure: returns a new array, never mutates inputs.
 */
export function classifyCellConflicts(
  cellConflicts: CellConflict[],
  baseline: VanillaBaseline
): CellConflict[] {
  return cellConflicts.map((c) => {
    const vanillaValue = lookupVanillaCellValue(
      baseline,
      c.tableName,
      c.primaryKeyValue,
      c.columnName
    );

    if (vanillaValue === undefined) {
      // A stale vanillaValue from a previous (richer) run must not
      // leak through if the current baseline lost the row. Strip the
      // field so the resulting CellConflict honestly reports "we
      // don't know what vanilla looks like here".
      const { vanillaValue: _stale, ...rest } = c;
      void _stale;
      return { ...rest, classification: "no-baseline" as const };
    }

    let classification: NonNullable<CellConflict["classification"]>;
    if (c.firstValue === vanillaValue || c.secondValue === vanillaValue) {
      classification = "one-keeps-vanilla";
    } else {
      classification = "both-diverge";
    }

    return { ...c, vanillaValue, classification };
  });
}

function indexByPrimaryKey(
  rows: SchemaField[][],
  dbVersion: DBVersion,
  pkIdx: number
): Map<string, SchemaField[]> {
  const out = new Map<string, SchemaField[]>();
  const pkType = dbVersion.fields[pkIdx]?.field_type;
  if (!pkType) return out;
  for (const row of rows) {
    const cell = row[pkIdx];
    if (!cell) continue;
    let resolved: string;
    try {
      resolved = resolveKeyValue(pkType, cell.fields);
    } catch {
      continue;
    }
    if (resolved === "") continue;
    // Last write wins on duplicate PK within a file (shouldn't happen for
    // a sane table; keeping the latest matches engine behaviour).
    out.set(resolved, row);
  }
  return out;
}
