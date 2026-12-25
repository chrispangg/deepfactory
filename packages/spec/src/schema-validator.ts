import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import commonSchema from "../schemas/common.schema.json" with { type: "json" };
import importSchema from "../schemas/import.schema.json" with { type: "json" };
import factorySchema from "../schemas/factory.schema.json" with { type: "json" };
import workerSchema from "../schemas/worker.schema.json" with { type: "json" };
import runnerSchema from "../schemas/runner.schema.json" with { type: "json" };
import automationSchema from "../schemas/automation.schema.json" with { type: "json" };
import webhookSchema from "../schemas/webhook.schema.json" with { type: "json" };
import scorerSchema from "../schemas/scorer.schema.json" with { type: "json" };
import benchmarkSuiteSchema from "../schemas/benchmark-suite.schema.json" with { type: "json" };
import benchmarkTaskSchema from "../schemas/benchmark-task.schema.json" with { type: "json" };
import componentExportsSchema from "../schemas/component-exports.schema.json" with { type: "json" };
import settingsSchema from "../schemas/settings.schema.json" with { type: "json" };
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

// Imported, not read from disk, so they are also there when the CLI is built as one file.
const SCHEMAS = {
  "common.schema.json": commonSchema,
  "import.schema.json": importSchema,
  "factory.schema.json": factorySchema,
  "worker.schema.json": workerSchema,
  "runner.schema.json": runnerSchema,
  "automation.schema.json": automationSchema,
  "webhook.schema.json": webhookSchema,
  "scorer.schema.json": scorerSchema,
  "benchmark-suite.schema.json": benchmarkSuiteSchema,
  "benchmark-task.schema.json": benchmarkTaskSchema,
  "component-exports.schema.json": componentExportsSchema,
  "settings.schema.json": settingsSchema,
};

let cachedAjv: Ajv2020 | null = null;
const cachedValidators = new Map<SchemaKind, ValidateFunction>();

function getAjv(): Ajv2020 {
  if (cachedAjv) return cachedAjv;

  const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    allowUnionTypes: true,
  });

  for (const [filename, schema] of Object.entries(SCHEMAS)) {
    ajv.addSchema({ $id: filename, ...schema }, filename);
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
