export interface SchemaField {
  // name?: string;
  type: SCHEMA_FIELD_TYPE | "Buffer";
  fields: Field[];
  isKey?: boolean;
  //   resolvedKeyValue?: string;
}

export interface AmendedSchemaField extends SchemaField {
  name: string;
  resolvedKeyValue: string;
}

export interface NewPackedFile {
  name: string;
  schemaFields?: SchemaField[];
  file_size?: number;
  version?: number;
  tableSchema?: DBVersion;
  buffer?: Buffer;
  readBuffer?: boolean;
}

export interface PackedFile {
  name: string;
  file_size: number;
  start_pos: number;
  is_compressed?: boolean;
  schemaFields?: SchemaField[];
  entryCount?: number;
  version?: number;
  guid?: string;
  tableSchema?: DBVersion;
  text?: string;
  buffer?: Buffer;
}

export interface PackHeader {
  header: Buffer;
  byteMask: number;
  refFileCount: number;
  pack_file_index_size: number;
  pack_file_count: number;
  header_buffer: Buffer;
}

export interface Pack {
  name: string;
  path: string;
  packedFiles: PackedFile[];
  packHeader: PackHeader;
  lastChangedLocal: number;
  size: number;
  dependencyPacks?: string[];
  readTables: string[] | "all";
}

export interface PackFileCollision {
  firstPackName: string;
  secondPackName: string;
  fileName: string;
  areSameSize?: boolean;
}

export interface PackTableCollision extends PackFileCollision {
  secondFileName: string;
  key: string;
  value: string;
}

/**
 * A column-level disagreement: two packs both touch the same row (matched by
 * primary key) but differ on a non-key column.
 *
 * v1 (Phase 4a) carries only A↔B values; the optional baseline fields are
 * populated by Phase 4c once the vanilla baseline v2 (column values, not just
 * presence) is wired in. `classification` lets the severity ranker upgrade or
 * downgrade these findings without re-walking the row data.
 */
export interface CellConflict {
  firstPackName: string;
  secondPackName: string;
  /** Bare table name, e.g. "units_tables". */
  tableName: string;
  /** Full DB packed-file path on the first pack, e.g. "db\\units_tables\\data__". */
  fileName: string;
  /** Full DB packed-file path on the second pack. */
  secondFileName: string;
  /** Name of the field that identifies the row. */
  primaryKeyField: string;
  /** Stringified PK value (the same shape resolveKeyValue produces). */
  primaryKeyValue: string;
  /** Name of the non-key column whose value differs. */
  columnName: string;
  /** Stringified value from firstPack. */
  firstValue: string;
  /** Stringified value from secondPack. */
  secondValue: string;
  /** Stringified vanilla baseline value, when known. Phase 4c onward. */
  vanillaValue?: string;
  /**
   * - "no-baseline":                    no vanilla value to compare against (Phase 4a default)
   * - "both-diverge":                   both packs differ from vanilla and from each other
   * - "one-keeps-vanilla":              one pack equals vanilla, the other diverges
   * - "both-equal-vanilla-but-redundant": both packs match vanilla — overwrite is a no-op
   */
  classification?:
    | "no-baseline"
    | "both-diverge"
    | "one-keeps-vanilla"
    | "both-equal-vanilla-but-redundant";
}

// e.g. unit_ability_superseded_abilities_set_elements_tables
export type DBFileName = string;
export type DBFieldName = string;
export type PackName = string;
export type PackedFileSuffix = string;

export interface DBRefOrigin {
  originDBFileName: DBFileName;
  targetDBFileName: DBFileName;
  value: string;
  originFieldName: DBFieldName;
  targetFieldName: DBFieldName;
  originFileSuffix: PackedFileSuffix;
}

// DB Table can have its own ID field (key) and a foreign table field (key with is_reference)
export interface PackTableReferences {
  ownKeys: Record<DBFileName, Record<DBFieldName, string[]>>;
  refs: Record<DBFileName, Record<DBFieldName, string[]>>;
  refOrigins: Record<DBFileName, DBRefOrigin[]>;
}

export interface UniqueIdsCollision {
  tableName: string;
  fieldName: string;
  value: UniqueId;
  valueTwo: UniqueId;
  firstPackName: string;
  secondPackName?: string;
}

export interface UniqueId {
  value: string;
  packFileName: string;
  tableRow: string[];
  packName: string;
}

export interface ScriptListenerCollision {
  packFileName: string;
  value: ScriptListener;
  valueTwo: ScriptListener;
  firstPackName: string;
  secondPackName?: string;
}

export interface FileAnalysisError {
  msg: string;
  lineNum?: number;
  colNum?: number;
  packName: string;
  packFileName: string;
}

export interface FileToFileReference {
  reference: string;
  packName: string;
  packFileName: string;
}

export interface ScriptListener {
  value: string;
  packFileName: string;
  packName: string;
  position: number;
}

export interface SuppressedIntraModFindings {
  scriptListenerCollisions: Record<PackName, ScriptListenerCollision[]>;
  uniqueIdsCollisions: Record<PackName, UniqueIdsCollision[]>;
  missingFileRefs: Record<PackName, Record<DBFileName, FileToFileReference[]>>;
}

export interface SuppressedVanillaCoexistenceFindings {
  uniqueIdsCollisions: Record<PackName, UniqueIdsCollision[]>;
  scriptListenerCollisions: Record<PackName, ScriptListenerCollision[]>;
}

export interface PackCollisions {
  packFileCollisions: PackFileCollision[];
  packTableCollisions: PackTableCollision[];
  missingTableReferences: Record<PackName, DBRefOrigin[]>;
  uniqueIdsCollisions: Record<PackName, UniqueIdsCollision[]>;
  scriptListenerCollisions: Record<PackName, ScriptListenerCollision[]>;
  packFileAnalysisErrors: Record<string, Record<DBFileName, FileAnalysisError[]>>;
  missingFileRefs: Record<PackName, Record<DBFileName, FileToFileReference[]>>;
  /**
   * Optional sidecar: findings partitioned out of the main buckets because they're
   * self-contained within a single pack (noise for mod-vs-mod conflict review).
   * Additive — older callers can ignore it.
   */
  suppressedIntraMod?: SuppressedIntraModFindings;
  /**
   * Optional sidecar: findings where one side is a vanilla / CA DLC pack. These
   * are mod-overrides-vanilla coexistence (last-loaded wins), not mod↔mod
   * conflicts. Additive — older callers can ignore it.
   */
  suppressedVanillaCoexistence?: SuppressedVanillaCoexistenceFindings;
  /**
   * Optional sidecar: aggregate counts per severity tier, computed by the
   * severity ranker (PLAN §4.5). Additive — older callers can ignore it.
   */
  severityHistogram?: SeverityHistogram;
  /**
   * Optional sidecar: per-detector map of `findingKey → severity`, where
   * finding keys are the stable strings produced by the severity ranker's
   * key builders. Callers use this to filter/sort findings in the UI
   * without mutating the original detector output. Additive.
   */
  severityAnnotations?: SeverityAnnotations;
  /**
   * Optional sidecar: column-level diffs between two packs that overwrite
   * the same row. Populated by the column-level diff detector
   * (Phase 4). Additive — older callers can ignore it.
   */
  packCellConflicts?: CellConflict[];
}

export type Severity = "Critical" | "High" | "Medium" | "Low" | "Info";

export interface SeverityHistogram {
  Critical: number;
  High: number;
  Medium: number;
  Low: number;
  Info: number;
}

export interface SeverityAnnotations {
  packFileCollisions: Record<string, Severity>;
  packTableCollisions: Record<string, Severity>;
  missingTableReferences: Record<string, Severity>;
  uniqueIdsCollisions: Record<string, Severity>;
  scriptListenerCollisions: Record<string, Severity>;
  packFileAnalysisErrors: Record<string, Severity>;
  missingFileRefs: Record<string, Severity>;
  packCellConflicts?: Record<string, Severity>;
}

export type SCHEMA_FIELD_TYPE =
  | "Boolean"
  | "OptionalStringU8"
  | "StringU8"
  | "F32"
  | "I16"
  | "I32"
  | "I64"
  | "F64"
  | "ColourRGB"
  | "StringU16";

export type FIELD_TYPE =
  | "Int16"
  | "Int8"
  | "UInt8"
  | "String"
  | "Buffer"
  | "F32"
  | "I32"
  | "I16"
  | "I64"
  | "F64";
export type FIELD_VALUE = number | string | Buffer | undefined;

export interface Field {
  type: FIELD_TYPE;
  val: FIELD_VALUE;
}

export interface DBVersion {
  version: number;
  fields: DBField[];
  localised_fields?: DBField[];
  localised_key_order?: number[];
}

export interface DBField {
  name: string;
  field_type: SCHEMA_FIELD_TYPE;
  is_key: boolean;
  default_value: string;
  is_filename: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  filename_relative_path?: any;
  is_reference: string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lookup?: any;
  description: string;
  ca_order: number;
  is_bitwise: number;
  enum_values: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  is_part_of_colour?: any;
}

export const LocFields: DBField[] = [
  {
    name: "key",
    field_type: "StringU16",
    default_value: "",
    is_key: true,
    is_filename: false,
    is_reference: [],
    description: "",
    ca_order: 0,
    is_bitwise: 0,
    enum_values: {},
  },
  {
    name: "text",
    field_type: "StringU16",
    default_value: "",
    is_key: true,
    is_filename: false,
    is_reference: [],
    description: "",
    ca_order: 0,
    is_bitwise: 0,
    enum_values: {},
  },
  {
    name: "tooltip",
    field_type: "Boolean",
    default_value: "false",
    is_key: true,
    is_filename: false,
    is_reference: [],
    description: "",
    ca_order: 0,
    is_bitwise: 0,
    enum_values: {},
  },
];

export const LocVersion: DBVersion = {
  version: 1,
  fields: LocFields,
};
