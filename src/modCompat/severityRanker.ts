import {
  CellConflict,
  DBFileName,
  DBRefOrigin,
  FileAnalysisError,
  FileToFileReference,
  PackCollisions,
  PackFileCollision,
  PackName,
  PackTableCollision,
  ScriptListenerCollision,
  Severity,
  SeverityAnnotations,
  SeverityHistogram,
  UniqueIdsCollision,
} from "../packFileTypes";

/**
 * Five-tier severity, centralized here so any future retune lives in one
 * place (per PLAN §4.5). The type itself is declared in packFileTypes so
 * it can ride on the IPC sidecar (`PackCollisions.severityAnnotations`)
 * without creating a module-to-module dependency cycle for renderer code.
 */
export const SEVERITY_ORDER: Severity[] = ["Critical", "High", "Medium", "Low", "Info"];

export const emptyHistogram = (): SeverityHistogram => ({
  Critical: 0,
  High: 0,
  Medium: 0,
  Low: 0,
  Info: 0,
});

export const emptyAnnotations = (): SeverityAnnotations => ({
  packFileCollisions: {},
  packTableCollisions: {},
  missingTableReferences: {},
  uniqueIdsCollisions: {},
  scriptListenerCollisions: {},
  packFileAnalysisErrors: {},
  missingFileRefs: {},
  packCellConflicts: {},
});

// ---------------------------------------------------------------------------
// Key builders. Keep these pure and deterministic — callers (UI, tests) must
// be able to rebuild them from a finding without extra context.
// ---------------------------------------------------------------------------

export const packFileCollisionKey = (c: PackFileCollision): string =>
  `${c.firstPackName}|${c.secondPackName}|${c.fileName}`;

export const packTableCollisionKey = (c: PackTableCollision): string =>
  `${c.firstPackName}|${c.secondPackName}|${c.fileName}|${c.secondFileName}|${c.key}|${c.value}`;

export const missingTableReferenceKey = (packName: PackName, ref: DBRefOrigin): string =>
  `${packName}|${ref.originDBFileName}|${ref.targetDBFileName}|${ref.originFieldName}|${ref.value}|${ref.originFileSuffix}`;

export const uniqueIdsCollisionKey = (c: UniqueIdsCollision): string =>
  `${c.firstPackName}|${c.secondPackName ?? ""}|${c.tableName}|${c.fieldName}|${c.value.value}`;

export const scriptListenerCollisionKey = (c: ScriptListenerCollision): string =>
  `${c.firstPackName}|${c.secondPackName ?? ""}|${c.value.value}|${c.packFileName}`;

export const fileAnalysisErrorKey = (
  packName: PackName,
  fileName: DBFileName,
  err: FileAnalysisError
): string => `${packName}|${fileName}|${err.lineNum ?? ""}|${err.colNum ?? ""}|${err.msg}`;

export const missingFileRefKey = (
  packName: PackName,
  originFile: DBFileName,
  ref: FileToFileReference
): string => `${packName}|${originFile}|${ref.packFileName}|${ref.reference}`;

export const cellConflictKey = (c: CellConflict): string =>
  `${c.firstPackName}|${c.secondPackName}|${c.fileName}|${c.secondFileName}|${c.primaryKeyValue}|${c.columnName}`;

// ---------------------------------------------------------------------------
// Per-detector severity rules. v1 is pessimistic-Medium wherever we lack the
// context a later phase will provide (column-diff against vanilla, Lua AST
// diff, overhaul classifier). Every rule is a pure function of the finding.
// ---------------------------------------------------------------------------

/**
 * File syntax errors in Lua / XML / scripts. The merged game state won't
 * load the broken file; that's a hard break regardless of what else is in
 * the load order.
 */
export const severityForFileAnalysisError = (_err: FileAnalysisError): Severity => "Critical";

/**
 * uniqueIdsCollisions only runs against tables registered in
 * `gameToTablesWithNumericIds`, so every surviving collision here is a
 * duplicate numeric PK the engine rejects at load. → Critical by construction.
 */
export const severityForUniqueIdsCollision = (_c: UniqueIdsCollision): Severity => "Critical";

/**
 * missingFileRefs — a pack file references an asset (texture, variant,
 * etc.) that isn't present anywhere in the enabled set. Silently falls back
 * to vanilla or missing-asset placeholder at runtime. High until Phase 4
 * can distinguish "target exists in vanilla" (→ Info) vs truly dangling.
 */
export const severityForMissingFileRef = (_ref: FileToFileReference): Severity => "High";

/**
 * missingTableReferences — intentionally pessimistic Medium until the
 * baseline loader lets us discriminate "exists in vanilla" from "truly
 * dangling". Once the baseline is wired (Phase 4), truly-dangling refs
 * upgrade to Critical and vanilla-resolved ones demote to Info. v1 holds
 * them all at Medium so we don't drown the Critical+High view.
 */
export const severityForMissingTableReference = (_ref: DBRefOrigin): Severity => "Medium";

/**
 * packTableCollisions — row-level collision where two packs write the same
 * PK. Can't say whether columns actually diverge until Phase 4's column
 * diff. Medium v1.
 */
export const severityForPackTableCollision = (_c: PackTableCollision): Severity => "Medium";

/**
 * Same-name listener registered by two different packs. Could be identical
 * function bodies (Info) or fighting bodies (High). We lack a Lua AST diff
 * until Phase 5, so Medium is the honest pessimistic tier.
 */
export const severityForScriptListenerCollision = (_c: ScriptListenerCollision): Severity =>
  "Medium";

/**
 * packFileCollisions — two packs ship the same asset path. `areSameSize` is
 * a cheap byte-identical-ish proxy; treat it as Info (benign last-loaded
 * wins, no behaviour change). Everything else is Medium until the overhaul
 * classifier (Phase 6) can demote cross-overhaul overlaps to Low.
 */
export const severityForPackFileCollision = (c: PackFileCollision): Severity =>
  c.areSameSize ? "Info" : "Medium";

/**
 * packCellConflicts — two packs disagree on the value of the same non-key
 * column on the same row. Without a vanilla baseline we can't tell whether
 * one pack is merely restoring vanilla behaviour while the other diverges
 * (last-loaded wins, possibly fine) or whether both packs are intentionally
 * editing (a real fight). Phase 4a parks every cell conflict at Medium.
 *
 * Phase 4c will widen this to read `c.classification`:
 *  - "both-equal-vanilla-but-redundant" → Info
 *  - "one-keeps-vanilla"                → High
 *  - "both-diverge"                     → High
 *  - "no-baseline"                      → Medium (current default)
 */
export const severityForCellConflict = (c: CellConflict): Severity => {
  switch (c.classification) {
    case "both-equal-vanilla-but-redundant":
      return "Info";
    case "one-keeps-vanilla":
      return "High";
    case "both-diverge":
      return "High";
    case "no-baseline":
    default:
      return "Medium";
  }
};

// ---------------------------------------------------------------------------
// Ranker — pure. Builds the full annotation map + the aggregate histogram
// in a single pass, deduping findings that appear under multiple pack keys
// (which happens for uniqueIds + listener collisions: the detector pushes
// the same object into both sides' buckets).
// ---------------------------------------------------------------------------

export interface RankResult {
  histogram: SeverityHistogram;
  annotations: SeverityAnnotations;
}

export function rankPackCollisions(packCollisions: PackCollisions): RankResult {
  const histogram = emptyHistogram();
  const annotations = emptyAnnotations();

  const tally = (s: Severity) => {
    histogram[s] += 1;
  };

  // packFileCollisions — flat list; each entry is one unique collision.
  for (const coll of packCollisions.packFileCollisions) {
    const key = packFileCollisionKey(coll);
    if (key in annotations.packFileCollisions) continue;
    const s = severityForPackFileCollision(coll);
    annotations.packFileCollisions[key] = s;
    tally(s);
  }

  // packTableCollisions — flat list; each entry is one unique row collision.
  for (const coll of packCollisions.packTableCollisions) {
    const key = packTableCollisionKey(coll);
    if (key in annotations.packTableCollisions) continue;
    const s = severityForPackTableCollision(coll);
    annotations.packTableCollisions[key] = s;
    tally(s);
  }

  // missingTableReferences — keyed per pack; each pack's refs are distinct
  // by construction (originDBFileName + value + suffix).
  for (const [packName, refs] of Object.entries(packCollisions.missingTableReferences)) {
    for (const ref of refs) {
      const key = missingTableReferenceKey(packName, ref);
      if (key in annotations.missingTableReferences) continue;
      const s = severityForMissingTableReference(ref);
      annotations.missingTableReferences[key] = s;
      tally(s);
    }
  }

  // uniqueIdsCollisions — the detector pushes each collision into BOTH
  // pack buckets (firstPackName and secondPackName). Dedup by the pair key
  // so we only tally once.
  for (const collisions of Object.values(packCollisions.uniqueIdsCollisions)) {
    for (const coll of collisions) {
      const key = uniqueIdsCollisionKey(coll);
      if (key in annotations.uniqueIdsCollisions) continue;
      const s = severityForUniqueIdsCollision(coll);
      annotations.uniqueIdsCollisions[key] = s;
      tally(s);
    }
  }

  // scriptListenerCollisions — same two-sided bucketing as uniqueIds.
  for (const collisions of Object.values(packCollisions.scriptListenerCollisions)) {
    for (const coll of collisions) {
      const key = scriptListenerCollisionKey(coll);
      if (key in annotations.scriptListenerCollisions) continue;
      const s = severityForScriptListenerCollision(coll);
      annotations.scriptListenerCollisions[key] = s;
      tally(s);
    }
  }

  // packFileAnalysisErrors — nested Record<pack, Record<file, errors[]>>.
  for (const [packName, fileToErrors] of Object.entries(packCollisions.packFileAnalysisErrors)) {
    for (const [fileName, errors] of Object.entries(fileToErrors)) {
      for (const err of errors) {
        const key = fileAnalysisErrorKey(packName, fileName, err);
        if (key in annotations.packFileAnalysisErrors) continue;
        const s = severityForFileAnalysisError(err);
        annotations.packFileAnalysisErrors[key] = s;
        tally(s);
      }
    }
  }

  // missingFileRefs — nested Record<pack, Record<originFile, refs[]>>.
  for (const [packName, fileToRefs] of Object.entries(packCollisions.missingFileRefs)) {
    for (const [originFile, refs] of Object.entries(fileToRefs)) {
      for (const ref of refs) {
        const key = missingFileRefKey(packName, originFile, ref);
        if (key in annotations.missingFileRefs) continue;
        const s = severityForMissingFileRef(ref);
        annotations.missingFileRefs[key] = s;
        tally(s);
      }
    }
  }

  // packCellConflicts — flat list. Each entry is one (pkValue, columnName)
  // pair; the column-level diff detector emits canonical-direction findings
  // only, so no two-sided dedup is needed.
  if (packCollisions.packCellConflicts) {
    annotations.packCellConflicts = annotations.packCellConflicts ?? {};
    for (const cell of packCollisions.packCellConflicts) {
      const key = cellConflictKey(cell);
      if (key in annotations.packCellConflicts) continue;
      const s = severityForCellConflict(cell);
      annotations.packCellConflicts[key] = s;
      tally(s);
    }
  }

  return { histogram, annotations };
}

// ---------------------------------------------------------------------------
// UI filter — returns a new PackCollisions with each detector's findings
// narrowed to those matching `selectedSeverity`. Pure: never mutates input.
// Gracefully no-ops when annotations are missing (old data) or when the
// filter is "All" — those paths are the common steady-state hot path, so
// keep them zero-copy.
// ---------------------------------------------------------------------------

export type SeverityFilter = Severity | "All";

export function applySeverityFilter(
  packCollisions: PackCollisions,
  selected: SeverityFilter
): PackCollisions {
  if (selected === "All") return packCollisions;
  if (!packCollisions.severityAnnotations) return packCollisions;
  const ann = packCollisions.severityAnnotations;
  const keep = (tier: Severity | undefined) => tier === selected;

  // Flat arrays: plain filter.
  const packFileCollisions = packCollisions.packFileCollisions.filter((c) =>
    keep(ann.packFileCollisions[packFileCollisionKey(c)])
  );
  const packTableCollisions = packCollisions.packTableCollisions.filter((c) =>
    keep(ann.packTableCollisions[packTableCollisionKey(c)])
  );
  // packCellConflicts is optional on PackCollisions; missing → undefined,
  // empty array stays empty.
  const cellAnn = ann.packCellConflicts ?? {};
  const packCellConflicts = packCollisions.packCellConflicts
    ? packCollisions.packCellConflicts.filter((c) => keep(cellAnn[cellConflictKey(c)]))
    : packCollisions.packCellConflicts;

  // Flat Record<PackName, T[]>: rebuild with filtered arrays, drop empties
  // so the UI's count reducers don't see vestigial buckets.
  const missingTableReferences: PackCollisions["missingTableReferences"] = {};
  for (const [packName, refs] of Object.entries(packCollisions.missingTableReferences)) {
    const filtered = refs.filter((ref) =>
      keep(ann.missingTableReferences[missingTableReferenceKey(packName, ref)])
    );
    if (filtered.length > 0) missingTableReferences[packName] = filtered;
  }

  const uniqueIdsCollisions: PackCollisions["uniqueIdsCollisions"] = {};
  for (const [packName, colls] of Object.entries(packCollisions.uniqueIdsCollisions)) {
    const filtered = colls.filter((c) => keep(ann.uniqueIdsCollisions[uniqueIdsCollisionKey(c)]));
    if (filtered.length > 0) uniqueIdsCollisions[packName] = filtered;
  }

  const scriptListenerCollisions: PackCollisions["scriptListenerCollisions"] = {};
  for (const [packName, colls] of Object.entries(packCollisions.scriptListenerCollisions)) {
    const filtered = colls.filter((c) =>
      keep(ann.scriptListenerCollisions[scriptListenerCollisionKey(c)])
    );
    if (filtered.length > 0) scriptListenerCollisions[packName] = filtered;
  }

  // Nested Record<PackName, Record<fileName, T[]>>: filter the innermost
  // array; drop empty file buckets; drop empty pack buckets.
  const packFileAnalysisErrors: PackCollisions["packFileAnalysisErrors"] = {};
  for (const [packName, fileToErrors] of Object.entries(packCollisions.packFileAnalysisErrors)) {
    const filteredPack: Record<DBFileName, typeof fileToErrors[string]> = {};
    for (const [fileName, errors] of Object.entries(fileToErrors)) {
      const filtered = errors.filter((err) =>
        keep(ann.packFileAnalysisErrors[fileAnalysisErrorKey(packName, fileName, err)])
      );
      if (filtered.length > 0) filteredPack[fileName] = filtered;
    }
    if (Object.keys(filteredPack).length > 0) packFileAnalysisErrors[packName] = filteredPack;
  }

  const missingFileRefs: PackCollisions["missingFileRefs"] = {};
  for (const [packName, fileToRefs] of Object.entries(packCollisions.missingFileRefs)) {
    const filteredPack: Record<DBFileName, typeof fileToRefs[string]> = {};
    for (const [originFile, refs] of Object.entries(fileToRefs)) {
      const filtered = refs.filter((ref) =>
        keep(ann.missingFileRefs[missingFileRefKey(packName, originFile, ref)])
      );
      if (filtered.length > 0) filteredPack[originFile] = filtered;
    }
    if (Object.keys(filteredPack).length > 0) missingFileRefs[packName] = filteredPack;
  }

  return {
    ...packCollisions,
    packFileCollisions,
    packTableCollisions,
    missingTableReferences,
    uniqueIdsCollisions,
    scriptListenerCollisions,
    packFileAnalysisErrors,
    missingFileRefs,
    packCellConflicts,
    // Histogram/annotations carry through unchanged so the UI can still
    // render the unfiltered counts alongside the filtered view.
  };
}
