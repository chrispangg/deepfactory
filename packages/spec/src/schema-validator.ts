import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import type { Diagnostic } from "./types.ts";

export type SchemaKind =
  | "factory"
  | "worker"
  | "runner"
  | "automation"
  | "webhook"
  | "scorer"
  | "benchmark-suite"
  | "benchmark-task"
  | "import"
  | "component-exports"
  | "settings";

const ALL_SCHEMA_FILES = [
  "common.schema.json",
  "import.schema.json",
  "factory.schema.json",
  "worker.schema.json",
  "runner.schema.json",
  "automation.schema.json",
  "webhook.schema.json",
  "scorer.schema.json",
  "benchmark-suite.schema.json",
  "benchmark-task.schema.json",
  "component-exports.schema.json",
  "settings.schema.json",
] as const;

let cachedAjv: Ajv2020 | null = null;
const cachedValidators = new Map<SchemaKind, ValidateFunction>();

function getSchemasDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "schemas");
}

function getAjv(): Ajv2020 {
  if (cachedAjv) return cachedAjv;

  const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    allowUnionTypes: true,
  });

  const schemasDir = getSchemasDir();
  for (const filename of ALL_SCHEMA_FILES) {
    const raw = JSON.parse(readFileSync(join(schemasDir, filename), "utf8")) as Record<
      string,
      unknown
    >;
    ajv.addSchema({ $id: filename, ...raw }, filename);
  }

  cachedAjv = ajv;
  return ajv;
}

export function validateAgainstSchema(
  kind: SchemaKind,
  data: unknown,
  file: string,
): Diagnostic[] {
  const ajv = getAjv();
  const schemaId = `${kind}.schema.json`;

  let validate = cachedValidators.get(kind);
  if (!validate) {
    const fn = ajv.getSchema(schemaId);
    if (!fn) {
      throw new Error(`Bundled Open Factory schema not found: ${schemaId}`);
    }
    validate = fn;
    cachedValidators.set(kind, fn);
  }

  const valid = validate(data);
  if (valid || !validate.errors) {
    return [];
  }

  const seen = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  for (const err of validate.errors) {
    const path = err.instancePath || "/";
    const detail =
      err.keyword === "additionalProperties" && err.params && "additionalProperty" in err.params
        ? `${err.message} ('${String(err.params.additionalProperty)}')`
        : err.message ?? "Schema validation failed";
    const key = `${path}:${detail}`;
    if (seen.has(key)) continue;
    seen.add(key);

    diagnostics.push({
      severity: "error",
      code: "SCHEMA_VALIDATION_ERROR",
      message: `${path}: ${detail}`,
      file,
      instancePath: path,
    });
  }

  return diagnostics;
}
