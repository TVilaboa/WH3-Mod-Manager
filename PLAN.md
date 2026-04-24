# WH3MM Deep Conflict Analyzer — Plan (v2, reality-checked)

_Last updated: 2026-04-21 • Target game: Total War: Warhammer 3 (AppID 1142710) • Fork: https://github.com/TVilaboa/WH3-Mod-Manager_

## 0. One-paragraph summary

WH3-Mod-Manager already does much more than a shallow filename check: it ships **7 detectors** (file overlap, DB PK collisions, FK/missing-reference validation, unique numeric-ID collisions, Lua listener-name collisions, XML/Lua syntax, file-to-file asset refs) that decode pack files in TypeScript against a bundled `src/schema/schema_wh3.json`. The problem is not a UI-surfacing gap — **all 7 detector outputs already render as tabs in `CompatScreen.tsx`** (corrected 2026-04-22; see §1 Correction note). The real problem is that none of them do **column-level divergence analysis on shared primary keys** — which is the exact class of conflict behind your Weather-vs-Day-Night, Ultimate-Lighting-vs-Battle-Weather, and Heraldry-vs-Heraldrize bugs. The revised plan is therefore: **extend, don't replace**. Phase A stays in TypeScript, adds the missing detectors and surfaces the hidden ones in a richer UI, introduces *compat-patch awareness* (suppress A↔B findings when a third mod C reconciles them — validated directly against your "OvN Lost World + Dark Land Orcs Compatibility patch" case), and tiers severity so overhaul mods (SFO, Rome Total War, Millenium) don't drown out real signals. Phase B (optional, later) introduces a Rust `wh3-conflict-core` sidecar for vanilla-baseline diffs, automatic rpfm-schemas updates, and deep semantic rule packs.

---

## 1. Ground-truth snapshot of WH3MM (for our fork)

### Build verification (ran against TVilaboa/WH3-Mod-Manager@HEAD)

Confirmed in a Linux sandbox — obvious caveats that translate favorably to Windows:

- `yarn install --frozen-lockfile --ignore-engines --ignore-scripts` — completes. `--ignore-engines` is needed because `package.json` pins `node>=24.14.0 <25` and the sandbox has Node 22. `--ignore-scripts` skips native-module postinstalls that pull Windows/macOS prebuilds from a mirror the sandbox doesn't allow (`@mongodb-js/zstd`, `lz4-napi`, `electron`). On your Windows dev box with Node 24 these postinstalls will succeed normally and none of the flags are needed.
- `yarn --ignore-engines typecheck` (i.e. `tsc --noEmit`) — **passes clean** in ~15s. No type errors anywhere in the fork.
- `yarn --ignore-engines test` (Vitest) — **51 tests pass across 16 files**; 3 test files fail to import because they instantiate Electron (no binary present in sandbox). The pure-logic tests in `test/appSlice.bisect.node.test.ts`, `test/modSortingHelpers.node.test.ts`, and `test/nodeGraph/*` all run green. Those `.node.test.ts` files are our template for adding detector tests.
- Runtime (`yarn start` / `yarn make`) not attempted: requires Electron binary + display server. Not a WH3MM issue, a sandbox one.

Implications for the plan:
- No fork-level blockers. Fork builds as-is.
- Node engine is `>=24.14.0 <25` — worth calling out explicitly when you onboard.
- Test infra is healthy and follows a clear convention (`test/**/*.node.test.ts`, Vitest, `--config vitest.config.mts`). New detectors slot straight in.
- `@xyflow/react` and `reactflow` are already deps (used by the node-graph feature). The mod-conflict graph in §6.2 should reuse this instead of pulling in d3 or react-force-graph — keeps UX and bundle size consistent.
- Native modules present (`@mongodb-js/zstd`, `lz4-napi`, `winreg`, `electron`) confirm Windows is the supported platform; no new native deps from Phase A.



### What already exists (don't rebuild)

> **Correction (2026-04-22):** The original draft of this table claimed 5 of 7 detector outputs were hidden in the UI. That is incorrect on `master` at the point this branch was cut (`0011d47 update version` + `cd5e207 compat screen improvements`). Every entry below now reflects the actual state of `src/components/CompatScreen.tsx`. The original claim is preserved verbatim in §1 line-50 bullet + §1 "what WH3MM genuinely misses" bullet 6 below, each annotated with the correction; §10 Phase 1 exit criteria are therefore already met and Phase 1 is skipped.

| File (under `src/`) | Lines | What it detects | Surfaced in UI? |
| --- | --- | --- | --- |
| `modCompat/packFileCollisions.ts` | 175 | Same filename path shipped by ≥2 packs; flags same-size vs different-size | ✅ CompatScreen tab "Files" |
| `modCompat/packTableCollisions.ts` | 438 | Primary-key collisions inside decoded DB tables | ✅ CompatScreen tab "Tables" |
| `modCompat/missingDBTableReferences.ts` | 545 | FK integrity via `gameToDBFieldsThatReference` reference graph; finds broken refs across merged mods | ✅ CompatScreen tab "Missing Keys" |
| `modCompat/uniqueDBTableIndices.ts` | 187 | Duplicate numeric IDs in WH3-specific tables | ✅ CompatScreen tab "Duplicate Keys" |
| `modCompat/scriptFileListenerNames.ts` | 157 | Regex-extracts `core:add_listener` names from Lua; flags collisions | ✅ CompatScreen tab "Duplicate Listener Names" |
| `modCompat/fileSyntaxChecks.ts` | 178 | Parses `.variantmeshdefinition` / `.wsmodel` / `.xml.material` with `fast-xml-parser`, Lua with `luaparse`; records parse errors + outbound refs | ✅ CompatScreen tab "File Errors" |
| `modCompat/fileToFileReferences.ts` | 89 | Cross-checks outbound asset refs from the above against every mod's `packedFiles` | ✅ CompatScreen tab "Missing Files" |
| `modCompat/packFileCompatManager.ts` | 102 | Orchestrator; returns `PackCollisions` struct with all 7 result arrays | Entry point |

### What WH3MM uses under the hood

- **Pack parser**: `readPacksWorker.ts` (485 lines) + `packFileSerializer.ts` (3624 lines) decode binary pack headers, file index, and the raw typed fields (StringU8/U16, I32/I64, F32/F64, Bool). `chunkSchemaIntoRows()` reconstructs rows, `resolveKeyValue()` decodes individual field values.
- **Schema**: static, bundled at `src/schema/schema_wh3.json` — a TypeScript-friendly port of rpfm-schemas. Not auto-updated with upstream.
- **State**: Redux Toolkit. `store.ts` is 13 lines; all state lives in `appSlice.ts` (1715 lines). Mod type has an explicit optional `loadOrder: number` field; array order in `currentPreset.mods` is kept in sync with `loadOrder` and is what `used_mods.txt` is written from (`ipcMainListeners.ts` around 7977–7988).
- **IPC**: channel `"getCompatData"` (ipcMainListeners.ts:4382–4428) runs the full analysis on demand, streams `"setPackCollisionsCheckProgress"` events, ends with `"setPackCollisions"`. Result cached by mod-list signature.
- **Existing UI**: `src/components/CompatScreen.tsx` reads `packCollisions` from Redux and renders all 7 detector outputs as tabs: Files, Tables, Missing Keys, Duplicate Keys, Duplicate Listener Names, File Errors, Missing Files, plus a Help tab. ~~renders **only** `packFileCollisions` + `packTableCollisions` (the `missingTableReferences` render is commented out)~~ — the original draft claim; corrected 2026-04-22.

### Before-baseline: the actual CompatScreen output today (124 enabled mods)

Measured from the user's running instance at v2.19.1:

| Tab | Raw count |
| --- | ---: |
| Files | **9,016** |
| Tables | **5,388** |
| Missing Keys (FK integrity) | **159** |
| Duplicate Keys | **9,539** |
| Duplicate Listener Names | **15** |
| File Errors (XML/Lua syntax) | **26** |
| Missing Files (asset refs) | **453** |
| **Total raw findings** | **24,636** |

This is the noise problem in a nutshell. 24,636 findings on a 124-mod list is not triagable by a human, and the existing UI offers no ranking, no grouping, no summary, and no "what does this mean" layer. A quick look by category, from screenshots:

- **Files (9016)** — things like `Unique_Faction_UI_III.pack` overlapping with `Heraldry.pack` on ~28 `ui/skins/...citybar...png` files. Almost certainly a real UI-skin conflict; buried among thousands of benign overlaps.
- **Missing Keys (159)** — `!als_fleets_of_fantasy.pack` referencing `mixu_uniform_brt_*` / `wh_main_uniform_brt_warden_at_arms_*` that don't exist in the merged modlist. These are **true positives** — the mod has an unstated dependency on Mixu's Legendary Lords (which is currently disabled).
- **Duplicate Keys (9539)** — huge count, but visually dominated by "`<mod>.pack` PK `X` also defined in `db.pack`" — i.e. a mod row overlaying the vanilla row for the same PK. Most are expected DLC/vanilla coexistence noise, not conflicts between mods.
- **Duplicate Listener Names (15)** — screenshot shows `!b_mixer.pack` redefining `set_loading_screen` across 15+ of its own Lua files. This is **intra-mod** (one pack registering many listeners under the same logical name for different battle scripts). It's not a conflict; it's a false positive the current detector doesn't filter out.
- **File Errors (26)** — real mod bugs: `bst_minotaur_base.variantmeshdefinition` "Attribute '/' is an invalid name" in `!!!gunking_BEASTMEN...pack`; unclosed tags in others. Actionable — these are shipped-broken XML.
- **Missing Files (453)** — long tails of `.wsmodel` asset paths referenced by `.variantmeshdefinition` files that don't exist in any enabled pack. The Beastmen gunking pack alone accounts for most.

Target outcome, stated as a concrete bar for the plan: **a default view that surfaces ≤100 findings** (down from 24,636), grouped by mod-pair, and with every row carrying a severity, a category, a one-sentence rationale, and a suggested action. Everything else goes into the "expected noise" bucket or into the on-demand LLM export.

### What WH3MM genuinely misses

These are the gaps that line up with your real-world conflict list:

1. **Column-level diff on shared PKs.** WH3MM reports "both mods edit row `wh_main_emp_inf_empire_captain`" but never tells you that mod A set `hit_points=8000` and mod B set `hit_points=12000`. Without column-level diff we can't separate redundant-duplicate from real-fight.
2. **No vanilla baseline.** Without knowing what vanilla says, a PK overlap where *one* mod keeps vanilla and the other diverges is indistinguishable from a real fight. The result: many false positives on total overhauls.
3. **No Lua AST.** Listener detection is a regex. Same function body vs different body, monkey-patches, nested hooks all look identical.
4. **No compat-patch awareness.** If mod C exists specifically to reconcile A and B (your "OvN Lost World + Dark Land Orcs Compatibility patch"), the analyzer should recognize that C's overrides cancel out the A↔B disagreement and demote those findings.
5. **No overhaul awareness / severity tiering.** SFO Grimhammer III, Total War: ROMEHAMMER, TW Millennium: Modern Warfare, Total War Legacy, Hecleas Grand Strategy all touch huge swaths of the game. Their findings dominate the report with mostly expected overlaps. We need to (a) detect "overhaul" mods via a footprint heuristic and (b) re-weight severity accordingly.
6. ~~**5 of 7 detector results never shown.** FK integrity, numeric-ID collisions, Lua listener collisions, syntax errors, missing asset refs — all computed today, all invisible.~~ — **Corrected 2026-04-22:** all 7 detector outputs are in fact already rendered as tabs in `src/components/CompatScreen.tsx`. The gap this bullet described does not exist. The signal-to-noise problem (24,636 raw findings) is real; the rendering problem is not. Phase 1 in §10 was written against this incorrect premise and is therefore skipped; the rest of §10 is unchanged.
7. **Schema staleness.** `schema_wh3.json` is a snapshot; upstream `rpfm-schemas` moves. When CA patches a table, WH3MM silently fails to decode until someone updates the bundle.

---

## 2. Revised design principles

1. **Extend, don't replace.** Every existing detector stays. New detectors live alongside, share the same worker pipeline, and feed a unified finding model.
2. **Divergence is the signal.** "Two mods touch the same thing" is never enough. "Two mods set the same field to different non-vanilla values" is.
3. **Compat patches are first-class.** If C reconciles A+B, we suppress the A↔B finding and tag C as the resolver. We learn this by comparing merged behavior, not by a naming convention.
4. **Severity must be earned.** Every `Critical`/`High` must name a specific bad outcome (crash, silent no-op, data loss, gameplay break). Noise goes to `Low`/`Info` and is filtered by default.
5. **Load order is input, not decoration.** Every finding includes the last-wins winner and what the loser silently loses.
6. **Preserve the existing IPC contract.** Don't break `getCompatData`; extend `PackCollisions` with new fields and keep old consumers working.

---

## 3. Architecture (revised)

### Phase A — stays in TypeScript, ships inside the fork

```
fork/ (TVilaboa/WH3-Mod-Manager)
├── src/
│   ├── modCompat/                       ← existing + new
│   │   ├── packFileCollisions.ts          (unchanged)
│   │   ├── packTableCollisions.ts         (unchanged)
│   │   ├── missingDBTableReferences.ts    (unchanged)
│   │   ├── scriptFileListenerNames.ts     (unchanged)
│   │   ├── uniqueDBTableIndices.ts        (unchanged)
│   │   ├── fileSyntaxChecks.ts            (unchanged)
│   │   ├── fileToFileReferences.ts        (unchanged)
│   │   ├── packFileCompatManager.ts       (extended: new fields in result)
│   │   │
│   │   ├── columnLevelDiff.ts           ← NEW §4.1
│   │   ├── luaAstDiff.ts                ← NEW §4.2
│   │   ├── compatPatchDetector.ts       ← NEW §4.3
│   │   ├── overhaulClassifier.ts        ← NEW §4.4
│   │   ├── severityRanker.ts            ← NEW §4.5
│   │   └── semanticRules.ts             ← NEW §4.6 (data-driven)
│   │
│   ├── features/conflictAnalyzer/       ← NEW renderer feature
│   │   ├── AnalyzerPanel.tsx              (new tab alongside CompatScreen)
│   │   ├── FindingsTable.tsx
│   │   ├── ModGraph.tsx
│   │   ├── ResolutionWizard.tsx
│   │   └── hiddenDetectorsSection.tsx     (surfaces the 5 unrendered types)
│   │
│   └── schema/
│       ├── schema_wh3.json                (existing bundled)
│       └── vanillaBaseline.manifest.json  ← NEW §5 (keys present in vanilla)
│
├── data/
│   └── semanticRules/                   ← NEW, version-controlled rule packs
│       ├── balance.toml
│       ├── environment.toml   (weather / day-night / lighting)
│       ├── animation.toml     (anim / projectile / LOS)
│       └── heraldry.toml
│
└── test-corpus/                         ← untracked, local only
    └── known-conflicts.json               (your 7 cases, §9)
```

No new runtime dependencies beyond what WH3MM already has:
- `luaparse` (already used by `fileSyntaxChecks.ts`) — we can access its full AST, not just a regex pass.
- `fast-xml-parser` (already used) — unchanged.
- `@xyflow/react` / `reactflow` — **already deps** (used by the existing node-graph feature). Reuse for the mod-conflict graph view; no new dep required.

### Phase B — optional Rust sidecar (deferred)

Only if Phase A hits a real wall (vanilla-baseline coverage, schema auto-update, or a class of findings we can't do in TS at acceptable accuracy). Crate `wh3-conflict-core` with `rpfm_lib = "4.7"`, shipped as `resources/bin/wh3-conflict-core.exe` sidecar, invoked over JSON-RPC on stdin/stdout. Design kept in Appendix A for reference; **not scheduled**.

---

## 4. New detectors (Phase A)

### 4.1 Column-level diff on shared PKs — the big one

Today, `packTableCollisions.ts` says "mod A and mod B both edit row X in table T" and stops. The new detector runs _after_ it:

- For every PK collision reported, open both mods' decoded rows (already decoded in memory by `chunkSchemaIntoRows`) and walk columns.
- Classify per column:
  - **Equal** between A and B → ignore.
  - **A and B diverge, no vanilla baseline** → `Medium` "unresolved divergence on `T.col`".
  - **A and B diverge, one equals vanilla, one doesn't** → `Low` "one mod keeps vanilla, the other overrides; no fight".
  - **A and B both diverge from vanilla, different values** → `High` "real fight: A=<v1>, B=<v2>, winner under current load order = <x>".
  - **A and B both diverge from vanilla, equal values** → `Info` "both mods apply the same change; one is redundant".
  - **Divergence on a column flagged by schema as `is_reference`, and target row missing in merged data** → upgrade to `Critical`; this is `missingDBTableReferences` territory, cross-link.

Output: a new `packCellConflicts` array on `PackCollisions` with `{tableName, primaryKey, column, vanillaValue?, values: Record<modName, value>, winner: modName}`.

**Why this lights up your known conflicts:**
- Campaign Weather Overhaul (`2998630271`, currently disabled) / Campaign Day-Night Cycle (`3582813227`, enabled): both mods touch `campaign_environments_tables` / `campaign_weather_scenario_*_tables` (or similar) on the same keys. Today reported as PK collision; after this detector you see which column actually fights (`light_colour_scale`, `time_of_day_seconds`, `rain_probability`, etc.). This is **not** the same pair as `Ultimate Lighting × Battle Weather` — campaign-env tables and battle-env tables are different.
- Ultimate Lighting 2.0 / Battle Weather Overhaul: same story on **battle** lighting / weather tables (`battle_weather_types_tables`, `lighting_palette_tables`).
- Heraldry vs Heraldrize vs Uniforms: many of these mods coexist peacefully at PK level but fight on individual style columns — today that's an untriaged mass, after this you see which uniforms actually collide.
- Maneater not shooting: expected to show on `projectiles_tables.max_range` or `animations_tables.fire_anim` or similar; this detector surfaces the exact column so you can confirm.

### 4.2 Lua AST-aware diff

Upgrade `scriptFileListenerNames.ts` (keep it as a fast pre-pass) by adding `luaAstDiff.ts`:

- For every Lua file present in ≥2 mods, parse both with `luaparse` (already a dep).
- Build a normalized view: top-level assignments, function definitions (name → body hash), `core:add_listener` calls (listener name + event + body hash), `cm:add_first_tick_callback` calls (callback body hash).
- Compare views:
  - Same listener name + same event + different body hash → `High` "both mods hook event X; last-loaded wins, other dropped".
  - Same top-level function redefined with different body → `High` "function Y redefined; monkey-patch replaces monkey-patch".
  - Different listener names on same event → `Info`.
  - Whitespace/comment-only diff → suppress.
  - Parse failure → fall back to `fileSyntaxChecks.ts`'s existing reporting; do not guess.

Output: `packLuaConflicts` array on `PackCollisions`.

### 4.3 Compat-patch detector

This is the detector that recognizes the "OvN Lost World + Dark Land Orcs Compatibility patch" pattern. Algorithm:

1. After running column-level diff (§4.1), collect all unresolved divergences grouped by the pair of mods involved — call them `fights(A, B)`.
2. For each third enabled mod C loaded after both A and B, compute `suppressed(C | A, B)` = findings in `fights(A, B)` where C's value for the contested `(table, PK, col)` differs from both A's and B's (or from one of them, when that one equals vanilla) — i.e. C is going to overwrite the disagreement anyway.
3. If `|suppressed(C | A, B)| / |fights(A, B)| ≥ 0.6` **and** C touches ≥80% of the shared `(table, PK)` rows between A and B → classify C as a _compat patch_ for the pair.
4. For every such triple: tag those findings with `resolvedBy: C`, demote severity by one tier, and emit one `Info` finding "C is acting as a compat patch for A↔B (N conflicts reconciled)".

No reliance on names or authorship metadata — purely behavioral. We can eyeball-validate against your OvN case directly: if the detector fires on that triple, it works; if not, we tune thresholds.

**Bonus:** when the detector fires and C is _not currently loaded after both A and B_, we surface a `High` suggestion "compat patch C exists in your disabled set; enabling + reordering it would resolve N findings".

### 4.4 Overhaul classifier

A mod is classified as an _overhaul_ when its footprint exceeds thresholds:
- Touches ≥30 DB tables, OR
- Replaces ≥10 vanilla table files wholesale, OR
- Ships ≥25% of its rows as pure replacements of vanilla keys.

For SFO Grimhammer III, Total War: ROMEHAMMER, TW Millennium: Modern Warfare, Total War Legacy, Hecleas Grand Strategy — all expected to classify.

Classification affects severity, not detection:
- Between two overhauls: most column conflicts auto-demote to `Medium` (you're expected to pick one; noise).
- Between an overhaul and a small mod: column conflicts stay at their computed severity (the small mod is the one most likely to actually be broken).
- File overlaps where both are overhauls: demote to `Low` unless the overlap is on a Lua script or a core rules table.

Also surfaces a top-of-report banner: "Your enabled set contains 3 overhauls (SFO, Millennium, Legacy). Running two overhauls simultaneously is usually unsupported."

### 4.5 Severity ranker

One module, one responsibility: take the raw output of every detector (existing + new) and attach severity. Rules:

- `Critical`: dangling FK after merge, missing referenced asset file, Lua syntax broken in the merged state, duplicate unique numeric ID that the game will reject.
- `High`: column fight where both mods diverge from vanilla; identical listener hooks with divergent bodies; monkey-patched core script overridden.
- `Medium`: column divergence without vanilla baseline; file overlap with unknown semantics; heavy file overlap between non-overhaul mods.
- `Low`: loc string override; whitespace-only script diff; file overlap where both mods are overhauls.
- `Info`: byte-identical duplicate; both mods apply the same change; compat-patch resolution note.

All detectors emit a raw severity; the ranker is the only place allowed to up- or down-tier it, so tuning is centralized.

### 4.6 Semantic rule packs

Plain-text TOML files under `data/semanticRules/`, loaded at startup, turn generic "column divergence" findings into domain-aware copy. A rule names a table, a column pattern, and a severity/message override.

Seed rules, keyed to your known conflict list:

- `environment.toml`: tables like `campaign_environments_tables`, `battle_weather_environments_tables`, `lighting_tables` — any column fight between two mods → message "Weather/lighting fight: <A>'s and <B>'s environments will not both apply."
- `animation.toml`: `animations_tables`, `projectiles_tables`, `unit_projectiles_tables`, `battle_entities_tables` — column fight → "Animation/projectile mismatch; may cause visual failure or unit-not-firing bug."
- `heraldry.toml`: `heraldries_tables`, `faction_uniforms_tables`, `units_custom_battle_permissions_tables` — column fight → "Heraldry/uniform style override; visual will be inconsistent."
- `balance.toml`: `unit_stats_land_tables`, `unit_stats_naval_tables`, `kv_rules_tables` — column fight with both values numeric → "Balance fight on `<table>.<column>`: A=<v1> B=<v2> vanilla=<v0>."

Rule packs are iterated freely post-launch; they don't require a rebuild.

### 4.7 Intra-mod & DLC-coexistence noise suppression

Screenshot-validated: a huge fraction of current findings are not conflicts at all. Two cheap rules kill most of them before anything reaches the UI.

- **Intra-mod suppression.** Any finding whose entire set of contributors is a single pack is suppressed. The `!b_mixer.pack` case — one mod defining 15+ `set_loading_screen` listeners across its own battle scripts — is not a conflict between mods; it is the mod's own pattern. Applies to listener names, unique numeric IDs, and file-to-file references. Rendered as "self-note" in a collapsible subsection of the exec summary, never in the main findings list.
- **DLC/vanilla coexistence.** A PK present in exactly one enabled mod and in vanilla (or in a CA DLC pack) is coexistence, not a mod↔mod conflict. Collapses the ~9539 "Duplicate Keys" count dramatically — screenshots show these dominated by `data__` vs. mod-pack pairs, which are the mod-row-overrides-vanilla-row pattern. Requires the vanilla baseline loader (§5), which is the same machinery used by the column-level diff (§4.1). Free on top of existing work.
- **Same-mod multi-location override.** If a mod ships the same PK in multiple of its own table files, that's the mod's internal organization, not a conflict. Suppress.

Expected effect (my estimate based on the visible patterns in the screenshots): on the 24,636 baseline, these two rules alone should remove **60–80% of the Duplicate Keys and essentially all the Listener Name noise** without touching real signals.

### 4.8 Executive summary & bucket classifier

The detector layer produces findings. The classifier layer decides what a human should see first. Every finding after severity ranking gets assigned to exactly one of four buckets:

- **`real_conflict`** — two or more enabled mods disagree on a specific game-affecting value, with a named bad outcome (column-fight, contradictory Lua hook body, UI-asset override, heraldry/environment/balance rule pack match).
- **`mod_bug`** — issue inside a single mod, not a conflict between mods. XML/Lua parse errors, missing assets the mod itself references, broken FKs where the broken-reference target is the mod's own row, internally contradictory unique-ID assignments. Actionable (report to mod author, disable) regardless of other mods.
- **`expected_noise`** — benign pattern captured by a suppression rule: intra-mod duplication, DLC coexistence, byte-identical overlap, translation-only loc overrides. Counted in the summary but hidden by default.
- **`needs_context`** — real divergence we can't confidently classify from inside the tool: e.g. column-fight on a column the rule pack doesn't know, unknown-function Lua body diff, a file overlap where we can't tell which behavior is intended. These are the findings most valuable to send to an LLM for judgement (§4.9).

The UI leads with an executive summary panel (§6): `N_real_conflict` / `N_mod_bug` / `N_noise` / `N_needs_context`, with the dominant mod pairs named inline. Each bucket is its own view; severity is a secondary filter within each.

**Relationship to §4.7 suppression:** §4.7 is the *mechanism* that detects benign patterns (intra-mod duplication, DLC/vanilla coexistence, same-mod multi-location overrides); the `expected_noise` bucket is the *destination* those findings land in. Findings assigned here are **counted in the exec summary** (so the user always sees "N findings suppressed as expected noise") but **hidden from the default findings table**, reachable via a "show noise" toggle in the UI. No finding is silently dropped — everything flows through the bucket classifier and is addressable.

### 4.9 LLM-assisted analysis / export

Even with every detector and classifier above, there's a residual class of findings that benefit from a model's judgement more than a static rule — "is this heraldry overlap between mod X and mod Y actually what the user wants?", "is this Lua body diff semantically equivalent?", "given the user's hunch that Maneater isn't shooting, which of the top 10 findings is the best suspect?". We address this without making the tool itself depend on network or a third-party service, by emitting a **compact, self-contained markdown brief** the user can paste into any LLM.

Design:

- One-click "Export for LLM" button in the exec summary.
- Writes a single `~/Documents/WH3MM-conflict-report-<timestamp>.md` file, 4–12 KB typical, designed to fit comfortably in any model's context.
- Content:
  1. Modlist header: count, overhauls, stacked-overhaul warning, game + schema versions.
  2. Top 30–50 findings from the `real_conflict` and `needs_context` buckets, ranked by severity. Each with: mods involved, category, one-line description, evidence snippet (row values, listener names, file path), load-order winner, any matched semantic rule name.
  3. Unclassified but interesting: top 10 from `needs_context`.
  4. A pre-filled prompt (user-editable before sending) offering the model a small set of tasks: (a) explain which findings likely matter most, (b) group findings into likely root causes, (c) suggest enable/disable/reorder actions, (d) flag anything that looks like a missing compat patch.
  5. An optional "user hunches" section the user can type into before export — e.g., "Maneater (Ogre Pistols) isn't shooting" — which the prompt then asks the model to map to likely suspects from the findings.
- Everything in the export is a plain quote of data already present in the pack file — no authorship metadata, no network call, no telemetry. The user controls where it goes.

This is intentionally *not* a built-in LLM call. The value is in packaging the data tightly enough that a human+LLM pair can do the last-mile analysis the tool can't encode. A future Phase C could add a direct Claude API integration if we ever want it, but that's out of scope.

---

## 5. Vanilla baseline

The column-level diff needs a vanilla reference. Two options:

1. **Read the game's installed data packs directly.** `config.json` already stores `gameFolderPaths.wh3.dataFolder = C:\SteamLibrary\steamapps\common\Total War WARHAMMER III\data\`. We load those packs with the existing reader, same path. Authoritative, auto-tracks CA patches. Costs: disk time, one-time indexing per game version.

2. **Precomputed baseline manifest.** At build time we dump `{table, PK, column → value}` for vanilla into `schema/vanillaBaseline.manifest.json`. Lighter at runtime, staler after CA patches.

**Recommendation:** option 1 with a cache. On first run after a game-version change, we rebuild a local SQLite (`%AppData%/wh3mm/conflict-analyzer/vanilla.sqlite`) keyed by vanilla pack hashes. Subsequent runs read from cache. If the dataFolder is unavailable, we fall back gracefully: every column-fight becomes `Medium` "no vanilla baseline; unresolved divergence".

---

## 6. UI (inside the fork)

### 6.1 Where it lives

CompatScreen stays. We add a new top-level route/tab "Analyzer" (next to whatever tab CompatScreen lives in) — the existing CompatScreen keeps its current rendering and semantics. The new screen subscribes to the extended `PackCollisions` and renders everything.

### 6.2 Layout (single screen, 5 sections)

1. **Executive summary (top, always visible)**: four bucket counts (`real_conflict` / `mod_bug` / `expected_noise` / `needs_context`), with severity sub-breakdown for `real_conflict`. Dominant mod-pair names inline ("28 findings: Unique_Faction_UI_III ↔ Heraldry"). Stacked-overhaul warning. Vanilla-baseline-missing warning. Primary actions: **Run/Re-run**, **Export for LLM**, **Resolution Wizard**.
2. **Findings table**: virtualized, defaults to `real_conflict` bucket + `Critical`+`High` severity. Groupable by {mod-pair, category, severity, table}. Each row expands to show evidence: rows involved, values per mod, vanilla value, load-order winner, suggested resolution. Filter chips for bucket, category (File / DB / Lua / Loc / Asset / Semantic), severity.
3. **Mod bugs view**: separate tab with `mod_bug` findings, grouped by mod. This is where the Beastmen-gunking XML errors and the missing-wsmodel references go. Mod authors will appreciate this; users get "disable this mod, it's shipping broken".
4. **Mod graph**: nodes = enabled mods, edges = conflict-pairs weighted by severity (real_conflict bucket only). Click edge → filters findings table to that pair. Visually pops out overhauls and compat-patches as annotated nodes.
5. **Resolution wizard**: given the current findings, proposes minimum changes to silence all Critical+High:
   - "Load <compat-patch C> after <A, B> to resolve N findings."
   - "Reorder: move <mod X> to position <n> — load-order winner changes for Y findings, Z of which are the more desirable value."
   - "Disable <mod X> — removes N Critical/High findings; does not introduce new ones."
   Never auto-applies; only recommends.

### 6.3 Data flow

Redux state extended:

```ts
type PackCollisions = {
  // existing
  packFileCollisions: PackFileCollision[];
  packTableCollisions: PackTableCollision[];
  missingTableReferences: ...;
  uniqueIdsCollisions: ...;
  scriptListenerCollisions: ...;
  packFileAnalysisErrors: ...;
  missingFileRefs: ...;

  // new
  packCellConflicts: CellConflict[];       // §4.1
  packLuaConflicts: LuaConflict[];         // §4.2
  compatPatchResolutions: CompatResolution[]; // §4.3
  overhaulClassifications: OverhaulClassification[]; // §4.4
  analysisMeta: { vanillaBaselineLoaded: boolean; schemaVersion: string; ranAt: number; };
};
```

All additive: existing CompatScreen keeps working unchanged.

---

## 7. IPC & orchestration changes

Two distinct things share the name `getCompatData`; the plan treats them separately:

- **IPC channel** `"getCompatData"` — registered in `src/ipcMainListeners.ts:4382–4428`. This is the main-process listener that the renderer calls when the user clicks "Run"; it handles caching, progress events, and result dispatch. The channel contract stays unchanged; its **result shape** is extended additively (new fields on `PackCollisions`, no existing fields renamed or removed).
- **Orchestrator function** `getCompatData` — exported from `src/modCompat/packFileCompatManager.ts`. This is the pure-TS function the IPC handler calls. We extend **this** to run the new detectors after the existing ones and merge their output into the same `PackCollisions` result.

So: the IPC handler stays a thin wrapper; the orchestrator absorbs the new logic. New progress phases announced via `"setPackCollisionsCheckProgress"`:

```
phases: [
  "scan-pack-index",
  "decode-db-tables",
  "detect-file-collisions",      // existing
  "detect-pk-collisions",        // existing
  "detect-missing-refs",         // existing
  "detect-unique-ids",           // existing
  "detect-lua-listeners",        // existing, fast regex pass
  "detect-syntax",               // existing
  "detect-file-refs",            // existing
  "detect-column-diff",          // NEW, heaviest phase
  "detect-lua-ast",              // NEW
  "classify-overhauls",          // NEW
  "detect-compat-patches",       // NEW, runs last — needs all prior output
  "rank-severity",               // NEW
  "apply-semantic-rules"         // NEW
]
```

---

## 8. Caching & performance (even though perf isn't the goal)

We still want re-runs to be cheap, because you'll iterate a lot during the eval loop.

- Extend WH3MM's existing `getCompatData` cache (keyed by mod-list signature) to also key on schema version + vanilla baseline hash + detector-bundle version.
- Store decoded-row maps per pack hash in `%AppData%/wh3mm/conflict-analyzer/cache.sqlite` (zstd-compressed blobs). Lets us skip re-decoding unchanged packs across runs.
- 121 enabled mods × average N tables per mod is comfortably tractable in Node with workers; we don't need SharedArrayBuffer heroics.

---

## 8a. Test-modlist mocking

Some of our known-conflict cases (§9 rows 1, 5, 6, 7) involve mods that are not all currently enabled in the user's live preset. We don't want reproduction of a case to require mutating the live preset — that's lossy and error-prone. Instead, the analyzer supports **saved modlist snapshots** as a first-class input:

- In addition to running against `currentPreset.mods`, the analyzer accepts a `modlistSnapshot: {workshopId, enabled, loadOrder}[]` from a local JSON file under `%AppData%/wh3mm/conflict-analyzer/snapshots/`.
- The Analyzer panel (§6) gets a snapshot picker: *"Current preset"* (default) or any saved snapshot. "Save current as snapshot…" captures the live preset into a named JSON.
- Snapshots for the 7 test-corpus cases live under `test-corpus/snapshots/` (untracked) and are loaded by the Vitest runner for detector tests, so we can assert detector output against deterministic mock modlists.
- A snapshot is just a minimal view: `[{workshopId, enabled, loadOrder}]`. Everything else (pack bytes, decoded rows) still comes from the real pack files on disk.

This eliminates the `"currently enabled"` moving-target problem in §9 and makes the eval loop reproducible without asking the user to toggle mods back and forth.

---

## 9. Test corpus — your known conflicts

These are the acceptance cases. A finding is "correct" if it correctly identifies the conflict, is severity-appropriate, and lists the responsible mods.

| # | Case | Expected behavior of analyzer |
| --- | --- | --- |
| 1 | Campaign Weather Overhaul × Campaign Day-Night Cycle | Column-diff finding on an environment/time-of-day table; severity `High`; semantic rule upgrades message to "weather/environment fight". |
| 2 | Maneater (Ogre Pistols) not shooting — suspect set derived from name/author heuristic over enabled mods (full list in Appendix B): **Tier 1** (direct ranged-firing/LoS edits): `Steam Tank: Melee Shooting Restored` (3660390249), `True Sight: Improved Line of Sight` (3628832922), `Ordnance Targeting Fix` (3360445099), `Reloading Animations` (2858832821). **Tier 2** (global animation overhauls): `Sync Kills and broken animations FIXED` (3631768220), `Better Combat Animations` (3284296309), `More Animation` (2798690094), `Improved animation LOD` (3463280639), `Rocket Improvement: 9-Shot Volleys & Sunmaker Rework` (3647565210) | Column-diff on `projectiles_tables` / `missile_weapons_tables` / `unit_variants_tables`; animation-fragment diff on `animation_bind_to_fragment_types_tables` / `anim_meta_data_tables`; Lua AST finding on LOS or battle-state scripts; or a dangling FK on a fire/reload anim ID. Severity `High` (visible gameplay break). Analyzer output must name at least one Tier-1 suspect. |
| 3 | Heraldry, Flags and Banners × Heraldrize × Uniforms of... (pairwise) | Many column-diff findings on heraldry/uniform tables; classified as `Medium` by default; not flooded by PK-level noise. |
| 4 | Total War Legacy ↔ Hecleas Grand Strategy | Both classified as overhauls; column conflicts demoted to `Medium`; top-of-report banner flags "2 overhauls stacked". |
| 5 | Total War: ROMEHAMMER (`3064276076`, pack `t1r_rome_sparta.pack`, currently disabled) / TW Millennium: Modern Warfare / SFO Grimhammer III / Total War Legacy / Hecleas Grand Strategy | Each classified as an overhaul via footprint heuristic (§4.4); conflicts with small mods retain their severity; conflicts between overhauls demote to `Medium`/`Low`; stacked-overhauls banner fires. Eval run requires re-enabling ROMEHAMMER. |
| 6 | OvN Lost World (`3291116635`, enabled) × Dark Land Orcs (`2919542060`, currently disabled) × Compat Patch (`3682808909`, currently disabled) | Eval requires temporarily enabling Dark Land Orcs + compat patch. With all 3 loaded (patch last): compat-patch detector recognizes 3682808909, most A↔B findings tagged `resolvedBy: C`. With the patch disabled: `High` "compat patch 3682808909 exists and would resolve N findings". |
| 7 | Ultimate Lighting 2.0 (currently disabled) × Battle Weather Overhaul (currently enabled) | Column-diff on lighting/battle-env tables; `High` via semantic rule. Eval requires either temporarily re-enabling Ultimate Lighting 2.0 **or** running against a saved/mocked modlist snapshot (see §8a on test-modlist mocking) so the user doesn't have to mutate their live preset to reproduce a case. |

These cases drive both unit tests (with synthesized packs) and the manual eval in Phase 7.

---

## 10. Phased roadmap (revised)

| Phase | Deliverable | Exit criteria |
| --- | --- | --- |
| 0. Setup | Fork building on a Windows dev box; CompatScreen renders existing findings on 124-mod list | Baseline screenshots captured (✅ done); Workshop IDs mapped for test corpus (✅ mostly done) |
| 1. ~~Surface hidden detectors~~ **Skipped (already satisfied on `master`).** | ~~Extend CompatScreen to render the 5 currently-hidden detector outputs~~ | ~~User can see all 7 existing outputs with existing layout style; no new logic~~ — all 7 already render; verified 2026-04-22 against `cd5e207`. |
| 2. Intra-mod & DLC-coexistence suppression (§4.7) + vanilla-baseline loader v1 (§5) | Cheap filter rules in `packFileCompatManager.ts`; **and** the §5 vanilla-baseline loader at _presence-only_ fidelity (knows whether a `{table, PK}` exists in vanilla, not the column values yet). Column-value extraction for the full diff follows in Phase 4. Populates the SQLite cache at `%AppData%/wh3mm/conflict-analyzer/vanilla.sqlite` keyed by vanilla pack hashes. | Duplicate Keys count drops from 9539 to <2000; Listener Names count drops from 15 to 0 on self-listeners; Missing Files drops where the reference target exists in the same pack; first-run baseline build completes with a progress indicator and is cached for subsequent runs |
| 3. Severity ranker v1 (§4.5) | Central `severityRanker.ts`; tier every existing and suppressed finding; severity filter in UI | Default Critical+High view ≤ 500 findings on the 124-mod set (down from 24,636 raw) |
| 4. Column-level diff (§4.1) | `columnLevelDiff.ts` + vanilla-baseline loader v2 (upgrade from Phase 2's presence-only loader to full column-value extraction) | Campaign Day-Night ↔ Campaign Weather Overhaul case yields `High` column conflict on a campaign-env table (requires a test-modlist snapshot with 2998630271 enabled — see §8a); Ultimate Lighting 2.0 ↔ Battle Weather Overhaul yields `High` column conflict on a battle-env / lighting-palette table (snapshot with 2.0 enabled); Heraldry ↔ Unique_Faction_UI_III case identifies contested UI asset rows (when both enabled) |
| 5. Lua AST diff (§4.2) | `luaAstDiff.ts`, replaces regex on listener bodies | Listener collisions gain function-body divergence info; analyzer emits at least one Tier-1 suspect from Appendix B as a `High`-severity finding on the Maneater case |
| 6. Overhaul classifier + semantic rules (§4.4, §4.6) | `overhaulClassifier.ts`, `semanticRules.ts`, seed rule packs (environment/animation/heraldry/balance) | When SFO / Hecleas / Legacy / OvN enabled: all classified as overhauls; stacked-overhauls banner appears; semantic rule messages replace generic ones on the 5 known environment/heraldry cases |
| 7. Compat-patch detector (§4.3) | `compatPatchDetector.ts`; "resolved by C" tagging + misplaced-patch recommendations | With OvN + Dark Land Orcs + patch 3682808909 all enabled: detector recognizes C as the resolver; A↔B findings demoted. With patch disabled: `High` "compat patch 3682808909 exists and would resolve N findings" |
| 8. Bucket classifier + executive summary (§4.8) | `bucketClassifier.ts`; new summary header panel; `mod_bug` subview | Exec summary shows all four buckets with correct counts; default view shows ≤100 `real_conflict` findings on 124-mod set |
| 9. Analyzer panel polish + mod graph + resolution wizard (§6) | New Analyzer tab, react-flow based mod graph, resolution wizard | Resolution wizard recommends a named fix for each of the 7 test corpus cases |
| 10. LLM export (§4.9) | "Export for LLM" button; markdown brief writer; user-hunches field | Export on the 124-mod set produces <12KB markdown file containing ≤50 top findings with pre-filled prompt; user confirms copy-paste into an LLM yields useful analysis for at least 3 of the 7 corpus cases |
| 11. Eval + tune | Manual TP/FP pass over the full 124-mod modlist with the user | ≥95% of `real_conflict + Critical/High` are true positives by user judgement; total default view ≤ 100; 7/7 corpus cases correctly represented |
| 12. Upstream PR prep | Docs, Vitest suite expansion, screenshots | Two PRs ready: (a) surface hidden detectors + severity ranker + intra-mod suppression (low-risk, ships clear value); (b) full new detectors + Analyzer tab (larger). Both pass lint + CI. |
| 13. Workshop compat-patch discovery (investigation) | Research spike: given the enabled modlist + unresolved `real_conflict` findings, can we surface candidate compatibility patches already published on Steam Workshop? Scope the Workshop search surface available to an Electron client (SteamWebAPI `QueryFiles`, tag conventions, text search by workshop IDs + table names), index candidates by the mods they claim to patch (from title/description/required_items), cross-reference against our current findings to rank "likely resolves N of your conflicts". Deliverable is a design doc + a prototype module behind a feature flag; no persistent UI yet. | Prototype returns a ranked candidate list for at least 3 of the 7 test corpus cases (e.g. OvN + Dark Land Orcs surfaces `3682808909`); false-positive rate on the 124-mod set manually acceptable; documents the data sources and their rate/auth limits |
| 14. Auto-create compat patch (investigation) | Research spike into generating a minimal `.pack` that resolves detectable `real_conflict` findings programmatically. Two sub-questions: (a) what's writable — column-diff merges on scalar tables are low-risk; Lua body merges and asset overrides are not; (b) what's the author/IP boundary — auto-publishing or auto-editing other authors' packs is out of scope (§12), but emitting a local `user_compat_patch.pack` the user can load themselves may be in scope. Deliverable is a scoping doc, a whitelist of safe auto-merge cases, and a prototype that synthesizes a patch for one narrow class (e.g. `unit_stats_land_tables` numeric column fights with a user-chosen winner) end-to-end. | Prototype produces a valid `.pack` for at least 1 case from the test corpus; user loads it, game boots, the specific finding no longer surfaces; doc enumerates every finding class and marks it safe/unsafe/out-of-scope for auto-patching |

Phases 1–3 are the quickest user-visible wins: surface what's already computed, kill the obvious noise, and add severity-based filtering. By end of Phase 3 we should already have the 24,636 → sub-500 collapse. Phases 4–7 are the detection substance. Phase 8 introduces the bucket classifier and exec summary, which reshape the UI around usefulness. Phase 10 delivers the LLM export as the escape valve for the findings the tool can't judge on its own. Phases 13–14 are exploratory research spikes, not commitments: Phase 13 probes whether existing Workshop patches can close the "needs_context" gap without the user hunting manually, and Phase 14 scopes whether the analyzer can *author* a narrow class of compat patches itself (with explicit author/IP guardrails — §12 still forbids auto-editing other authors' packs).

---

## 11. Open risks

1. **Schema drift.** Bundled `schema_wh3.json` may already be stale vs current game version, which would silently invalidate column diffs. Mitigation: add a one-shot `scripts/updateSchema.ts` that pulls from rpfm-schemas main, normalizes to WH3MM's JSON format, diffs against the bundled copy, and warns at app start if diff > threshold. (Phase 3.)
2. **Vanilla baseline load time.** Parsing CA's data packs on first run could be slow; cached after. Mitigation: do it lazily on first "Run" click, show progress.
3. **Compat-patch heuristic tuning.** The 0.6/0.8 thresholds in §4.3 are guesses; they need to light up correctly on your OvN triple and not over-fire. Mitigation: log the detector's ratios in a debug pane, tune on your real data.
4. **Overhaul false-classification.** A small mod that happens to touch many tables (e.g. a framework) could get misclassified. Mitigation: explicit allowlist/denylist in `data/overhaulOverrides.toml`; override by author or workshop id.
5. **Bundled binary / license change.** Phase A introduces no new native dependencies, so no license or signing changes. Phase B (Rust sidecar) would; deferring keeps the fork simple.

---

## 12. Non-goals

- Automatically editing any mod's `.pack` file. Analyzer only recommends enable/disable/reorder.
- Cross-game support (Troy, 3K, Attila). Config.json confirms `wh2`/`threeKingdoms` slots exist but we scope to `wh3`.
- Replacing or migrating the existing `CompatScreen`. We add a new tab; deprecation is future work.
- A hosted/cloud version.
- Uploading anyone's mod data anywhere.

---

## Appendix A — Rust sidecar design (Phase B, deferred)

Kept for reference if Phase A hits a wall on vanilla coverage or schema freshness.

- New Rust workspace `native/wh3-conflict-core/` with crates `ingest` (rpfm_lib 4.7 wrapper), `detectors`, `cli` (clap + JSON-RPC over stdin/stdout).
- Ships as `resources/bin/wh3-conflict-core.exe` via electron-forge `extraResource`.
- Invoked from main process; streams NDJSON events to renderer.
- Bring-your-own-schemas pulled from https://github.com/Frodo45127/rpfm-schemas at first run, cached 7d.
- Would *only* replace the heavy decode+diff passes (column diff, vanilla baseline); existing TS detectors stay where they are.

Rationale for deferral: Phase A already unlocks your seven known cases. Introducing a Rust dep before validating the TS path would add build/signing complexity without a corresponding finding you couldn't detect otherwise.

---

## Appendix B — Open items going into Phase 1

1. ~~Confirm fork is cloneable and builds.~~ **Done.** Typechecks clean; 51 Vitest tests pass.
2. ~~Baseline screenshots of current CompatScreen on user's modlist.~~ **Done.** 24,636 findings across 7 tabs captured as the "before" number.
3. ~~Workshop IDs for test corpus.~~ **Done.** Both previously-open gaps resolved:
   - **Maneater (Ogre Pistols) not shooting — heuristic suspect set.** Since "Maneater" and "Ogre Pistols" are unit names, not mod names, I ran a keyword pass over `humanName` / `name` / `author` / `tags` / `categories` across the 121 enabled mods, scoring on four high-signal buckets (animation/variantmesh, projectile/weapon/missile, LoS/AI/firing, ogre-faction-specific) and three lower-signal ones (unit-stats, battle/combat overhaul, balance). 23 enabled mods hit at least one high-signal bucket. After pruning obvious false positives (substring "gun" inside "beastmen reskin", "voice pack", etc.), the ranked suspect list is:

     **Tier 1 — direct ranged-firing / LoS / reload edits (highest likelihood):**
     - `Steam Tank: Melee Shooting Restored` (`3660390249`) — by name, alters firing-while-engaged behaviour; almost certainly touches `unit_special_ability_phase_stat_effects_tables`, `projectiles_tables`, or a battle AI state table shared by all ranged units.
     - `True Sight: Improved Line of Sight` (`3628832922`) — modifies line-of-sight logic; a LoS-eval change that hides the Maneater's intended target from the firing solver would manifest exactly as "stands there, never shoots".
     - `Ordnance Targeting Fix` (`3360445099`) — ranged targeting/aim fix (name suggests artillery scope, but shared targeting tables e.g. `missile_weapons_tables`, `battle_ai_abilities_tables` could affect Ogre firearms).
     - `Reloading Animations` (`2858832821`) — if it edits `animation_bind_to_fragment_types_tables` or `anim_meta_data_tables` for pistol/gun reload fragments, the Maneater's reload cycle can hang, which presents as "not shooting".

     **Tier 2 — global animation overhauls (medium likelihood; they can break specific unit rigs):**
     - `Sync Kills and broken animations FIXED` (`3631768220`)
     - `Better Combat Animations` (`3284296309`)
     - `More Animation` (`2798690094`)
     - `Improved animation LOD` (`3463280639`) — LOD switches can cull fire anim if the distance-based table changes.
     - `Rocket Improvement: 9-Shot Volleys & Sunmaker Rework` (`3647565210`) — edits projectile/volley tables; low chance it shares rows with Ogre Pistols but worth checking.

     **Tier 3 — lower probability (unit-specific animation, UI/world effects):**
     - `Immersive Lord of Change Animation` (`2847151137`)
     - `More Giant Attack Animation` (`2987275363`)
     - `Weapon Teams on Walls` (`2854736437`)
     - `Variant Selector` (`2888171970`)
     - `Rotate Lords and Heroes (v7.0)` (`2793127003`)

     **Investigation plan for Phase 4/5 eval:** disable Tier 1 one-at-a-time, re-test the Maneater-not-shooting case in a custom battle; whichever disable restores firing is the offender. The analyzer should (after Phase 4) have surfaced at least one of these four in a `High` column-diff or animation-fragment finding touching the Maneater unit key.
   - **Rome Total War** found — it's **`Total War: ROMEHAMMER`** (`3064276076`, pack `t1r_rome_sparta.pack`, author "The 1st Rock", **currently disabled**). Only one mod in `config.json` with any "rome" substring across name/humanName/author/path/tags/categories. Overhaul-sized per tags (total conversion). Plan §9 row 5 updated to use this name + ID.
4. ~~Green light on phase ordering.~~ **Done.** Phases 1–3 (surface + suppress + rank) go first; new detectors (4–7) next; classifier + LLM export (8, 10) after the detectors have data to classify.
5. ~~LLM export scoping.~~ **Done.** Scope-locked as Phase 10 per §4.9.
