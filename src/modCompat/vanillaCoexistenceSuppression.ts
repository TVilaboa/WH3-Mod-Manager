import {
  PackCollisions,
  PackName,
  ScriptListenerCollision,
  SuppressedVanillaCoexistenceFindings,
  UniqueIdsCollision,
} from "../packFileTypes";

/**
 * A collision crosses vanilla when either side references a pack shipped by CA
 * (base game or DLC). Per PLAN §4.7, a PK present in exactly one enabled mod
 * and in vanilla is coexistence — the mod overrides vanilla (last-loaded wins),
 * not a mod-vs-mod conflict.
 */
const crossesVanilla = (
  c: { firstPackName: string; secondPackName?: string },
  vanillaPackNames: Set<PackName>
): boolean =>
  vanillaPackNames.has(c.firstPackName) ||
  (c.secondPackName !== undefined && vanillaPackNames.has(c.secondPackName));

/**
 * Partitions "mod vs vanilla" findings out of `uniqueIdsCollisions` and
 * `scriptListenerCollisions` so the default view stays focused on mod-vs-mod
 * conflicts. Nothing is dropped — suppressed entries land in
 * `suppressedVanillaCoexistence`.
 *
 * Pure function; does not mutate input. Intended to run after
 * `partitionIntraModFindings` so intra-pack noise has already been peeled off.
 */
export function partitionVanillaCoexistence(
  packCollisions: PackCollisions,
  vanillaPackNames: Set<PackName>
): PackCollisions {
  const suppressedUniqueIdsCollisions: Record<PackName, UniqueIdsCollision[]> = {};
  const filteredUniqueIdsCollisions: Record<PackName, UniqueIdsCollision[]> = {};
  for (const [packName, collisions] of Object.entries(packCollisions.uniqueIdsCollisions)) {
    const kept: UniqueIdsCollision[] = [];
    const suppressed: UniqueIdsCollision[] = [];
    for (const collision of collisions) {
      if (crossesVanilla(collision, vanillaPackNames)) {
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

  const suppressedScriptListenerCollisions: Record<PackName, ScriptListenerCollision[]> = {};
  const filteredScriptListenerCollisions: Record<PackName, ScriptListenerCollision[]> = {};
  for (const [packName, collisions] of Object.entries(packCollisions.scriptListenerCollisions)) {
    const kept: ScriptListenerCollision[] = [];
    const suppressed: ScriptListenerCollision[] = [];
    for (const collision of collisions) {
      if (crossesVanilla(collision, vanillaPackNames)) {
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

  const suppressedVanillaCoexistence: SuppressedVanillaCoexistenceFindings = {
    uniqueIdsCollisions: suppressedUniqueIdsCollisions,
    scriptListenerCollisions: suppressedScriptListenerCollisions,
  };

  return {
    ...packCollisions,
    uniqueIdsCollisions: filteredUniqueIdsCollisions,
    scriptListenerCollisions: filteredScriptListenerCollisions,
    suppressedVanillaCoexistence,
  };
}
