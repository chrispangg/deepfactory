import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020";
import type { HarnessAdapter, RunRecord } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedSkill, ResolvedWorker } from "@deepagentsdk/factory-spec";
import { isSafeModel } from "./repo-factory-limits.ts";

export const DYNAMIC_WORKER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const MAX_DYNAMIC_WORKER_DESCRIPTION_CHARS = 500;
export const MAX_DYNAMIC_WORKER_SYSTEM_PROMPT_CHARS = 8_000;
export const MAX_RESPONSE_SCHEMA_BYTES = 16 * 1024;
/** Default structured-output retries before a run fails with RESPONSE_SCHEMA_INVALID. */
export const DEFAULT_SCHEMA_MAX_RETRIES = 2;

export const DYNAMIC_WORKER_ROLES = ["implement", "review", "verify", "research"] as const;
export type DynamicWorkerRole = (typeof DYNAMIC_WORKER_ROLES)[number];

export interface DynamicWorkerSpec {
  name: string;
  description?: string;
  systemPrompt: string;
  role?: DynamicWorkerRole;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  skills?: string[];
  applyChanges?: boolean;
}

/** The normalized spec after validation; defaults are applied. */
export interface ValidatedDynamicWorkerSpec {
  name: string;
  description?: string;
  systemPrompt: string;
  role: DynamicWorkerRole;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  skills: string[];
  applyChanges: boolean;
}

/** The pinned snapshot persisted in a child run's `inputs.dynamicWorker`. */
export interface PinnedDynamicWorkerSpec {
  jobId?: string;
  workerName: string;
  role: DynamicWorkerRole;
  description?: string;
  systemPrompt: string;
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  skills: string[];
  applyChanges: boolean;
}

export interface DynamicWorkerParentDefaults {
  harness?: string;
  model?: string;
  reasoningLevel?: string;
}

export interface ValidateDynamicWorkerSpecOptions {
  factory?: CompiledFactory;
  harnesses?: Record<string, HarnessAdapter | unknown> | Iterable<string>;
  parentDefaults?: DynamicWorkerParentDefaults;
}

export type DynamicWorkerSpecValidationResult =
  | { ok: true; spec: ValidatedDynamicWorkerSpec }
  | { ok: false; problems: string[] };

/** Fields a dynamic worker spec must never contain. */
export const FORBIDDEN_DYNAMIC_WORKER_KEYS = new Set([
  "secrets",
  "networkPolicy",
  "mcpServers",
  "hooks",
  "runner",
  "spawnableBy",
  "requiredRepos",
]);

const ALLOWED_DYNAMIC_WORKER_KEYS = new Set([
  "name",
  "description",
  "systemPrompt",
  "role",
  "harness",
  "model",
  "reasoningLevel",
  "skills",
  "applyChanges",
]);

/** The MCP tools a dynamic (workflow) child run must never see or call. */
export const DYNAMIC_WORKER_FORBIDDEN_TOOLS = new Set([
  "spawn_child_run",
  "spawn_subagent",
  "run_workflow",
  "wait_for_workflow",
  "list_workflow_jobs",
  "cancel_workflow",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function harnessNamesFrom(
  harnesses: ValidateDynamicWorkerSpecOptions["harnesses"],
): Set<string> | undefined {
  if (!harnesses) return undefined;
  if (typeof harnesses === "object" && !(Symbol.iterator in harnesses)) {
    return new Set(Object.keys(harnesses));
  }
  const names = new Set<string>();
  for (const item of harnesses as Iterable<unknown>) {
    if (typeof item === "string") names.add(item);
    else if (item && typeof item === "object" && "type" in item) {
      const type = (item as { type?: unknown }).type;
      if (typeof type === "string") names.add(type);
    } else {
      names.add(String(item));
    }
  }
  return names;
}

function factorySkillNames(factory: CompiledFactory | undefined): Set<string> | undefined {
  if (!factory) return undefined;
  const names = new Set<string>();
  for (const skill of factory.skills) names.add(skill.name);
  for (const worker of Object.values(factory.workers)) {
    for (const skill of worker.skills) names.add(skill.name);
  }
  return names;
}

function optionalStringField(
  raw: Record<string, unknown>,
  key: string,
  problems: string[],
): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    problems.push(`Field '${key}' must be a non-empty string.`);
    return undefined;
  }
  return value.trim();
}

/**
 * Validates and normalizes a run-scoped dynamic worker spec. Shared by run start, run
 * execution (re-validation against the pinned factory) and workflow plan validation.
 */
export function validateDynamicWorkerSpec(
  raw: unknown,
  options: ValidateDynamicWorkerSpecOptions = {},
): DynamicWorkerSpecValidationResult {
  const problems: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, problems: ["Dynamic worker spec must be an object."] };
  }

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_DYNAMIC_WORKER_KEYS.has(key)) {
      problems.push(`Field '${key}' isn't allowed in a dynamic worker spec.`);
    } else if (!ALLOWED_DYNAMIC_WORKER_KEYS.has(key)) {
      problems.push(`Unknown dynamic worker field '${key}'.`);
    }
  }

  const rawName = raw.name;
  let name = "";
  if (typeof rawName !== "string" || !rawName.trim()) {
    problems.push("Field 'name' is required and must be a string.");
  } else {
    name = rawName.trim();
    if (!DYNAMIC_WORKER_NAME_RE.test(name)) {
      problems.push(
        "Field 'name' must match ^[a-z][a-z0-9_-]{0,31}$ (lowercase letters, digits, '_' and '-', starting with a letter).",
      );
    } else if (name === "foreman") {
      problems.push(`Dynamic worker name 'foreman' isn't allowed.`);
    } else if (name in Object.prototype) {
      problems.push(`Dynamic worker name '${name}' isn't allowed.`);
    }
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      problems.push("Field 'description' must be a string.");
    } else if (raw.description.length > MAX_DYNAMIC_WORKER_DESCRIPTION_CHARS) {
      problems.push(
        `Field 'description' must be at most ${MAX_DYNAMIC_WORKER_DESCRIPTION_CHARS} characters.`,
      );
    } else if (raw.description.trim()) {
      description = raw.description.trim();
    }
  }

  let systemPrompt = "";
  if (typeof raw.systemPrompt !== "string") {
    problems.push("Field 'systemPrompt' is required and must be a string.");
  } else {
    const trimmed = raw.systemPrompt.trim();
    if (!trimmed) {
      problems.push("Field 'systemPrompt' must not be empty.");
    } else if (raw.systemPrompt.length > MAX_DYNAMIC_WORKER_SYSTEM_PROMPT_CHARS) {
      problems.push(
        `Field 'systemPrompt' must be at most ${MAX_DYNAMIC_WORKER_SYSTEM_PROMPT_CHARS} characters.`,
      );
    } else {
      systemPrompt = trimmed;
    }
  }

  let role: DynamicWorkerRole = "implement";
  if (raw.role !== undefined) {
    if (typeof raw.role !== "string" || !(DYNAMIC_WORKER_ROLES as readonly string[]).includes(raw.role)) {
      if (raw.role === "foreman") {
        problems.push(`Dynamic worker role 'foreman' isn't allowed.`);
      } else {
        problems.push(`Field 'role' must be one of: ${DYNAMIC_WORKER_ROLES.join(", ")}.`);
      }
    } else {
      role = raw.role as DynamicWorkerRole;
    }
  }

  const harness = optionalStringField(raw, "harness", problems);
  const model = optionalStringField(raw, "model", problems);
  const reasoningLevel = optionalStringField(raw, "reasoningLevel", problems);

  const effectiveModel = (model ?? options.parentDefaults?.model)?.trim() || undefined;
  const effectiveReasoning =
    (reasoningLevel ?? options.parentDefaults?.reasoningLevel)?.trim() || undefined;
  if (
    (effectiveModel !== undefined || effectiveReasoning !== undefined) &&
    !isSafeModel(effectiveModel, effectiveReasoning)
  ) {
    problems.push("This model or reasoning level isn't allowed.");
  }

  const knownHarnesses = harnessNamesFrom(options.harnesses);
  if (harness !== undefined && knownHarnesses && !knownHarnesses.has(harness)) {
    problems.push(
      `Agent '${harness}' isn't configured on this server. Available: ${[...knownHarnesses].join(", ")}.`,
    );
  } else if (
    harness === undefined &&
    options.parentDefaults?.harness &&
    knownHarnesses &&
    !knownHarnesses.has(options.parentDefaults.harness)
  ) {
    problems.push(
      `Agent '${options.parentDefaults.harness}' isn't configured on this server. Available: ${[...knownHarnesses].join(", ")}.`,
    );
  }

  let skills: string[] = [];
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills)) {
      problems.push("Field 'skills' must be a list of skill names.");
    } else {
      const seen = new Set<string>();
      const knownSkills = factorySkillNames(options.factory);
      for (const item of raw.skills) {
        if (typeof item !== "string" || !item.trim()) {
          problems.push("Field 'skills' must contain non-empty skill name strings.");
          continue;
        }
        const skill = item.trim();
        if (knownSkills && !knownSkills.has(skill)) {
          problems.push(`Skill '${skill}' isn't in the factory snapshot.`);
          continue;
        }
        if (!seen.has(skill)) {
          seen.add(skill);
          skills.push(skill);
        }
      }
    }
  }

  let applyChanges = false;
  if (raw.applyChanges !== undefined) {
    if (typeof raw.applyChanges !== "boolean") {
      problems.push("Field 'applyChanges' must be true or false.");
    } else {
      applyChanges = raw.applyChanges;
    }
  }

  if (problems.length > 0) return { ok: false, problems };

  return {
    ok: true,
    spec: {
      name,
      ...(description ? { description } : {}),
      systemPrompt,
      role,
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      skills,
      applyChanges,
    },
  };
}

/** Throwing wrapper used where an invalid spec should stop a run from starting. */
export function assertValidDynamicWorkerSpec(
  raw: unknown,
  options: ValidateDynamicWorkerSpecOptions = {},
): ValidatedDynamicWorkerSpec {
  const result = validateDynamicWorkerSpec(raw, options);
  if (!result.ok) {
    throw new Error(`Invalid dynamic worker spec: ${result.problems.join(" ")}`);
  }
  return result.spec;
}

/** Turns a validated spec into the pinned shape stored on `runs.inputs.dynamicWorker`. */
export function pinDynamicWorkerSpec(
  spec: ValidatedDynamicWorkerSpec,
  jobId?: string,
): PinnedDynamicWorkerSpec {
  return {
    ...(jobId ? { jobId } : {}),
    workerName: spec.name,
    role: spec.role,
    ...(spec.description ? { description: spec.description } : {}),
    systemPrompt: spec.systemPrompt,
    ...(spec.harness ? { harness: spec.harness } : {}),
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.reasoningLevel ? { reasoningLevel: spec.reasoningLevel } : {}),
    skills: [...spec.skills],
    applyChanges: spec.applyChanges,
  };
}

/** Converts a persisted `inputs.dynamicWorker` snapshot back to a spec for re-validation. */
export function dynamicWorkerSpecFromInput(raw: unknown): DynamicWorkerSpec | null {
  if (!isPlainObject(raw)) return null;
  const rest: Record<string, unknown> = { ...raw };
  delete rest.jobId;
  delete rest.workerName;
  const name =
    typeof raw.workerName === "string"
      ? raw.workerName
      : typeof raw.name === "string"
        ? raw.name
        : raw.name;
  // Keep any unknown/forbidden keys so re-validation rejects a tampered pinned snapshot too.
  return { ...rest, name } as unknown as DynamicWorkerSpec;
}

export function readDynamicWorkerInput(inputs: Record<string, unknown> | undefined): unknown {
  return inputs?.dynamicWorker;
}

export function isDynamicWorkerRun(run: Pick<RunRecord, "inputs"> | { inputs?: Record<string, unknown> }): boolean {
  return isPlainObject(run.inputs?.dynamicWorker);
}

/** Resolves the validated spec's skills from the pinned factory snapshot. */
export function resolveDynamicWorkerSkills(
  factory: CompiledFactory | undefined,
  skillNames: string[],
): ResolvedSkill[] {
  if (!factory || skillNames.length === 0) return [];
  const byName = new Map<string, ResolvedSkill>();
  for (const skill of factory.skills) byName.set(skill.name, skill);
  for (const worker of Object.values(factory.workers)) {
    for (const skill of worker.skills) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }
  }
  const resolved: ResolvedSkill[] = [];
  for (const name of skillNames) {
    const skill = byName.get(name);
    if (skill) resolved.push(skill);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Structured output (responseSchema)
// ---------------------------------------------------------------------------

export interface ValidatedResponseSchema {
  ok: true;
  schema: Record<string, unknown>;
  serialized: string;
  bytes: number;
}

export interface InvalidResponseSchema {
  ok: false;
  problems: string[];
}

export type ResponseSchemaValidationResult = ValidatedResponseSchema | InvalidResponseSchema;

function matchesJsonType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

function schemaTypeAllows(value: unknown, rawType: unknown): boolean {
  if (typeof rawType === "string") return matchesJsonType(value, rawType);
  if (Array.isArray(rawType)) {
    return rawType.some((type) => typeof type === "string" && matchesJsonType(value, type));
  }
  return true;
}

/** Finds obvious unsatisfiable schema constraints that AJV's meta-schema validation accepts. */
function findSchemaContradictions(node: unknown, path: string, problems: string[]): void {
  if (!isPlainObject(node)) return;
  if (node.type !== undefined) {
    if (Array.isArray(node.enum)) {
      for (const value of node.enum) {
        if (!schemaTypeAllows(value, node.type)) {
          problems.push(
            `Invalid response schema: enum value at ${path} contradicts declared type ${JSON.stringify(node.type)}.`,
          );
          break;
        }
      }
    }
    if (Object.hasOwn(node, "const") && !schemaTypeAllows(node.const, node.type)) {
      problems.push(
        `Invalid response schema: const value at ${path} contradicts declared type ${JSON.stringify(node.type)}.`,
      );
    }
  }
  if (Object.hasOwn(node, "const") && Array.isArray(node.enum)) {
    const constText = JSON.stringify(node.const);
    if (!node.enum.some((value) => JSON.stringify(value) === constText)) {
      problems.push(`Invalid response schema: const value at ${path} is not in enum.`);
    }
  }
  for (const key of ["properties", "$defs", "definitions", "patternProperties", "dependentSchemas"]) {
    const map = node[key];
    if (isPlainObject(map)) {
      for (const [name, child] of Object.entries(map)) {
        findSchemaContradictions(child, `${path}/${key}/${name}`, problems);
      }
    }
  }
  for (const key of ["items", "contains", "additionalProperties", "propertyNames", "not", "if", "then", "else"]) {
    if (isPlainObject(node[key])) findSchemaContradictions(node[key], `${path}/${key}`, problems);
  }
  for (const key of ["prefixItems", "allOf", "anyOf", "oneOf"]) {
    const list = node[key];
    if (Array.isArray(list)) {
      list.forEach((child, index) =>
        findSchemaContradictions(child, `${path}/${key}/${index}`, problems),
      );
    }
  }
}

/**
 * Validates and compiles a response schema up front: JSON-serializable object, <= 16 KiB,
 * compilable by AJV draft 2020-12.
 */
export function validateResponseSchema(schema: unknown): ResponseSchemaValidationResult {
  if (!isPlainObject(schema)) {
    return { ok: false, problems: ["Response schema must be a JSON Schema object."] };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return { ok: false, problems: ["Response schema must be JSON-serializable."] };
  }
  if (typeof serialized !== "string") {
    return { ok: false, problems: ["Response schema must be JSON-serializable."] };
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_RESPONSE_SCHEMA_BYTES) {
    return {
      ok: false,
      problems: [
        `Response schema is ${bytes} bytes, over the ${MAX_RESPONSE_SCHEMA_BYTES}-byte (16 KiB) limit.`,
      ],
    };
  }
  let cloned: Record<string, unknown>;
  try {
    cloned = JSON.parse(serialized) as Record<string, unknown>;
    const ajv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
    ajv.compile(cloned);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, problems: [`Invalid response schema: ${message}`] };
  }
  const contradictions: string[] = [];
  findSchemaContradictions(cloned, "/", contradictions);
  if (contradictions.length > 0) return { ok: false, problems: contradictions };
  return { ok: true, schema: JSON.parse(serialized) as Record<string, unknown>, serialized, bytes };
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors || errors.length === 0) return "value does not match the schema";
  return errors
    .slice(0, 8)
    .map((err) => {
      const path = err.instancePath || "/";
      const detail =
        err.keyword === "additionalProperties" &&
        err.params &&
        typeof err.params === "object" &&
        "additionalProperty" in err.params
          ? `${err.message} ('${String((err.params as Record<string, unknown>).additionalProperty)}')`
          : err.message ?? "is invalid";
      return `${path}: ${detail}`;
    })
    .join("; ");
}

export interface StructuredOutputValidator {
  schema: Record<string, unknown>;
  validate(value: unknown): { ok: true } | { ok: false; error: string };
  parseFinalSummary(summary: string): { ok: true; value: unknown } | { ok: false; error: string };
}

/** Strips a single surrounding ```json / ``` fence from a final reply, if present. */
export function stripSingleJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i);
  return match ? match[1]!.trim() : trimmed;
}

export function compileStructuredOutputValidator(
  schema: Record<string, unknown>,
): StructuredOutputValidator {
  const checked = validateResponseSchema(schema);
  if (!checked.ok) {
    throw new Error(checked.problems.join(" "));
  }
  const ajv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
  const validateFn: ValidateFunction = ajv.compile(JSON.parse(checked.serialized));
  const validate = (value: unknown): { ok: true } | { ok: false; error: string } => {
    if (validateFn(value)) return { ok: true };
    return { ok: false, error: formatAjvErrors(validateFn.errors) };
  };
  return {
    schema: checked.schema,
    validate,
    parseFinalSummary(summary: string) {
      const text = stripSingleJsonFence(summary);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        const message = err instanceof Error ? err.message : "invalid JSON";
        return { ok: false, error: `final reply is not valid JSON (${message})` };
      }
      const validated = validate(parsed);
      if (!validated.ok) return { ok: false, error: validated.error };
      return { ok: true, value: parsed };
    },
  };
}

/** Convenience helper: parse the final summary and validate it against the schema. */
export function parseStructuredOutput(
  summary: string,
  schema: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false; error: string } {
  return compileStructuredOutputValidator(schema).parseFinalSummary(summary);
}

export function buildResponseSchemaInstruction(schema: Record<string, unknown>): string {
  return [
    "",
    "# Structured Output Required",
    "Finish your final reply with only a single JSON value matching this JSON Schema. The final reply must be only a JSON value; no prose and no code fences. Prefer a clear final JSON object.",
    "JSON Schema:",
    JSON.stringify(schema, null, 2),
  ].join("\n");
}

export function buildSchemaRetryMessage(error: string, schema: Record<string, unknown>): string {
  return [
    "Your previous final reply did not satisfy the required JSON response schema.",
    `Validation error: ${error}`,
    "Return only JSON matching this JSON Schema. No prose and no code fences.",
    JSON.stringify(schema),
  ].join("\n");
}

/** The worker record shared by the normal-worker path and dynamic-worker base inheritance. */
export type DynamicWorkerBase = ResolvedWorker | undefined;
