import { DEEPFACTORY_EXTENSION, findUnknownExtensionKeys } from "./parallel-stages.ts";
import type {
  CoordinatorDefaultDispatch,
  Diagnostic,
  ResolvedCoordinatorConfig,
  ResolvedWorker,
} from "./types.ts";

export const COORDINATOR_DEFAULT_DISPATCH_VALUES: readonly CoordinatorDefaultDispatch[] = [
  "worker",
  "blueprint",
  "auto",
];

export const COORDINATOR_EXTENSION_KEYS = [
  "defaultDispatch",
  "workers",
  "boardColumns",
] as const;

const VALID_DEFAULT_DISPATCH = new Set<string>(COORDINATOR_DEFAULT_DISPATCH_VALUES);
const KNOWN_COORDINATOR_KEYS = new Set<string>(COORDINATOR_EXTENSION_KEYS);

/**
 * Parses and validates optional `x-deepfactory.coordinator` settings declared at the top level of
 * `factory.yaml`.
 *
 * Supported declarative keys:
 * - `defaultDispatch?: "worker" | "blueprint" | "auto"`
 * - `workers?: string[]` (every entry must name a declared worker in `factory.workers`)
 * - `boardColumns?: string[]` (non-empty list of unique non-empty column labels)
 */
export function readCoordinatorExtension(input: {
  extension: unknown;
  workers: Record<string, ResolvedWorker>;
}): { coordinator?: ResolvedCoordinatorConfig; diagnostics: Diagnostic[] } {
  const { extension, workers } = input;
  const diagnostics = findUnknownExtensionKeys(extension, "the factory", ["coordinator"]);
  const raw = (extension as { coordinator?: unknown } | null | undefined)?.coordinator;
  if (raw === undefined || diagnostics.some((d) => d.severity === "error")) {
    return { diagnostics };
  }

  const reject = (message: string) => {
    diagnostics.push({
      severity: "error",
      code: "INVALID_COORDINATOR_EXTENSION",
      message: `'${DEEPFACTORY_EXTENSION}.coordinator' on the factory: ${message}`,
      file: "factory.yaml",
    });
  };

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    reject("must be a mapping.");
    return { diagnostics };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_COORDINATOR_KEYS.has(key)) {
      diagnostics.push({
        severity: "warning",
        code: "UNKNOWN_EXTENSION_KEY",
        message: `'${DEEPFACTORY_EXTENSION}.coordinator.${key}' on the factory is unknown, so it's ignored.`,
        file: "factory.yaml",
      });
    }
  }

  const resolved: ResolvedCoordinatorConfig = {};

  if (obj.defaultDispatch !== undefined) {
    if (
      typeof obj.defaultDispatch !== "string" ||
      !VALID_DEFAULT_DISPATCH.has(obj.defaultDispatch)
    ) {
      reject(
        `'defaultDispatch' must be one of ${COORDINATOR_DEFAULT_DISPATCH_VALUES.map((v) => `'${v}'`).join(", ")}, not '${String(obj.defaultDispatch)}'.`,
      );
    } else {
      resolved.defaultDispatch = obj.defaultDispatch as CoordinatorDefaultDispatch;
    }
  }

  if (obj.workers !== undefined) {
    if (!Array.isArray(obj.workers)) {
      reject("'workers' must be a list of declared worker names.");
    } else {
      const seen = new Set<string>();
      const validWorkers: string[] = [];
      for (const entry of obj.workers) {
        if (typeof entry !== "string" || entry.trim().length === 0) {
          reject("every entry in 'workers' must be a non-empty worker name string.");
          continue;
        }
        const name = entry.trim();
        if (!Object.hasOwn(workers, name)) {
          const available = Object.keys(workers).sort().join(", ");
          reject(
            `worker '${name}' is not declared in this factory.${available ? ` Available workers: ${available}.` : ""}`,
          );
          continue;
        }
        if (seen.has(name)) {
          reject(`worker '${name}' is listed more than once in 'workers'.`);
          continue;
        }
        seen.add(name);
        validWorkers.push(name);
      }
      resolved.workers = validWorkers;
    }
  }

  if (obj.boardColumns !== undefined) {
    if (!Array.isArray(obj.boardColumns) || obj.boardColumns.length === 0) {
      reject("'boardColumns' must be a non-empty list of column names.");
    } else {
      const seen = new Set<string>();
      const validColumns: string[] = [];
      for (const entry of obj.boardColumns) {
        if (typeof entry !== "string" || entry.trim().length === 0) {
          reject("every entry in 'boardColumns' must be a non-empty string.");
          continue;
        }
        const column = entry.trim();
        if (seen.has(column)) {
          reject(`board column '${column}' is listed more than once in 'boardColumns'.`);
          continue;
        }
        seen.add(column);
        validColumns.push(column);
      }
      resolved.boardColumns = validColumns;
    }
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return { diagnostics };
  }

  return { coordinator: resolved, diagnostics };
}
