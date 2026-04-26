import * as path from "path";
import { Worker } from "worker_threads";
import * as schema from "../../schema/schema_wh3.json";
import appData from "../appData";
import { PackCollisions, Pack } from "../packFileTypes";

import { emptyPackFileToFileReferences, findMissingFileReferences } from "./fileToFileReferences";
import { emptyPackFileAnalysisErrors, packFileAnalysisErrors } from "./fileSyntaxChecks";
import { findPackTableReferencesOptimized, refSorting } from "./missingDBTableReferences";
import {
  emptyPackToScriptFilesWithListeners,
  processPackToScriptFilesWithListeners,
} from "./scriptFileListenerNames";
import { emptyPackToTablesWithUniqueIds, processPackToTablesWithUniqueIds } from "./uniqueDBTableIndices";
import { findPackFileCollisions } from "./packFileCollisions";
import { findPackTableCollisions } from "./packTableCollisions";
import { partitionIntraModFindings } from "./intraModSuppression";
import { partitionVanillaCoexistence } from "./vanillaCoexistenceSuppression";
import { rankPackCollisions } from "./severityRanker";
import { classifyCellConflicts, findColumnLevelDiffs } from "./columnLevelDiff";
import { VanillaBaseline } from "./vanillaBaseline";

export async function getCompatDataWithWorker(packsData: Pack[]): Promise<PackCollisions> {
  return await new Promise<PackCollisions>((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "readPacksWorker.js"), {
      workerData: { checkCompat: true, packsData, schema },
    });
    worker.on("message", resolve);
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (code !== 0) reject(new Error(`Stopped with  ${code} exit code`));
    });
  });
}

export function getCompatData(
  packsData: Pack[],
  onPackChecked?: (
    currentIndex: number,
    maxIndex: number,
    firstPackName: string,
    secondPackName: string,
    type: PackCollisionCheckType
  ) => void,
  baseline?: VanillaBaseline
): PackCollisions {
  const { missingRefs, uniqueIdsCollisions, scriptListenerCollisions, packFileAnalysisErrors } =
    findPackTableMissingReferencesAndRunAnalysis(packsData, onPackChecked);

  const missingFileRefs = findMissingFileReferences(packsData);

  // fs.writeFileSync("dumps/missingRefs.json", JSON.stringify(missingRefs));
  // fs.writeFileSync(
  //   "dumps/allVanillaPackNames.json",
  //   JSON.stringify(
  //     appData.allVanillaPackNames.filter(
  //       (packName) =>
  //         packName.startsWith("local_en") ||
  //         (!packName.startsWith("audio_") && !packName.startsWith("local_"))
  //     )
  //   )
  // );

  const rawCollisions: PackCollisions = {
    packFileCollisions: findPackFileCollisions(packsData, onPackChecked),
    packTableCollisions: findPackTableCollisions(packsData, onPackChecked),
    missingTableReferences: missingRefs,
    uniqueIdsCollisions,
    scriptListenerCollisions,
    packFileAnalysisErrors,
    missingFileRefs,
  };

  const withoutIntraMod = partitionIntraModFindings(rawCollisions, packsData);
  const afterSuppression = partitionVanillaCoexistence(
    withoutIntraMod,
    appData.allVanillaPackNames
  );

  // Phase 4d — column-level diff runs AFTER both suppression passes so we
  // never spend cycles on suppressed row collisions, and so the cell-level
  // findings honour the same intra-mod / vanilla-coexistence rules the rest
  // of the report does. Baseline-aware classification is optional: when the
  // caller passes a baseline we upgrade `no-baseline` findings to
  // `one-keeps-vanilla` / `both-diverge`, otherwise every cell conflict
  // stays at the structural-only severity floor (Medium per the ranker).
  const structuralCellConflicts = findColumnLevelDiffs(
    packsData,
    afterSuppression.packTableCollisions ?? []
  );
  const packCellConflicts = baseline
    ? classifyCellConflicts(structuralCellConflicts, baseline)
    : structuralCellConflicts;

  const withCellConflicts: PackCollisions = {
    ...afterSuppression,
    packCellConflicts,
  };

  // Severity ranking runs AFTER both suppression passes so the histogram
  // reflects what the user actually sees (PLAN §4.5). Pure, deterministic,
  // and fully additive — the returned object keeps every existing field.
  const { histogram, annotations } = rankPackCollisions(withCellConflicts);
  return {
    ...withCellConflicts,
    severityHistogram: histogram,
    severityAnnotations: annotations,
  };
}

export const emptyAllCompatDataCollections = () => {
  emptyPackToTablesWithUniqueIds();
  emptyPackToScriptFilesWithListeners();
  emptyPackFileAnalysisErrors();
  emptyPackFileToFileReferences();
};

export function findPackTableMissingReferencesAndRunAnalysis(
  packsData: Pack[],
  onPackChecked?: OnPackChecked
) {
  // keep this at top, these are populated inside findPackTableReferencesOptimized
  emptyAllCompatDataCollections();

  const missingRefs = findPackTableReferencesOptimized(packsData, onPackChecked);

  Object.values(missingRefs).forEach((refs) => refs.sort(refSorting));

  // fs.writeFileSync("dumps/packToTablesWithUniqueIds.json", JSON.stringify(packToTablesWithUniqueIds));
  const uniqueIdsCollisions = processPackToTablesWithUniqueIds();
  const scriptListenerCollisions = processPackToScriptFilesWithListeners();
  // fs.writeFileSync("dumps/uniqueIdsCollisions.json", JSON.stringify(uniqueIdsCollisions));
  // fs.writeFileSync(
  //   "dumps/packToScriptFilesWithListeners.json",
  //   JSON.stringify(packToScriptFilesWithListeners)
  // );
  // fs.writeFileSync("dumps/scriptListenerCollisions.json", JSON.stringify(scriptListenerCollisions));

  return {
    missingRefs,
    uniqueIdsCollisions,
    scriptListenerCollisions,
    packFileAnalysisErrors,
  } as PacksAnalysisData;
}
