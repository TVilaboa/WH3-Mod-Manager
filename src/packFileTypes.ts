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
