import type { BlueprintEdge, Diagnostic, ResolvedBlueprintStage } from "./types.ts";

export const DEEPFACTORY_EXTENSION = "x-deepfactory";

/** Warns about keys that this server doesn't know, because it would ignore them without a word. */
export function findUnknownExtensionKeys(raw: unknown, where: string, known: string[] = []): Diagnostic[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return [
      {
        severity: "error",
        code: "INVALID_EXTENSION",
        message: `'${DEEPFACTORY_EXTENSION}' on ${where} must be a mapping.`,
        file: "factory.yaml",
      },
    ];
  }
  return Object.keys(raw)
    .filter((key) => !known.includes(key))
    .map((key) => ({
      severity: "warning",
      code: "UNKNOWN_EXTENSION_KEY",
      message:
        key === "parallel"
          ? `'${DEEPFACTORY_EXTENSION}.parallel' on ${where} is ignored. It belongs on 'blueprint' or on a group of stages.`
          : key === "coordinator"
            ? `'${DEEPFACTORY_EXTENSION}.coordinator' on ${where} is ignored. It belongs at the top level of 'factory.yaml'.`
            : `'${DEEPFACTORY_EXTENSION}.${key}' on ${where} is unknown, so it's ignored.`,
      file: "factory.yaml",
    }));
}

function hasParallelInside(stage: ResolvedBlueprintStage | undefined): boolean {
  if (stage?.kind !== "scope") return false;
  return stage.parallel !== undefined || Object.values(stage.stages).some(hasParallelInside);
}

/**
 * Reads `x-deepfactory.parallel` of the Blueprint or a group: lists of stages that run at the same
 * time. A server that doesn't know it runs them one after another, so they have to be written that
 * way, and each list has to be a straight line that is entered at its first stage only.
 */
export function readParallelStages(level: {
  extension: unknown;
  where: string;
  start: BlueprintEdge[];
  stages: Record<string, ResolvedBlueprintStage>;
}): { parallel?: string[][]; diagnostics: Diagnostic[] } {
  const { extension, where, start, stages } = level;
  const diagnostics = findUnknownExtensionKeys(extension, where, ["parallel"]);
  const raw = (extension as { parallel?: unknown } | null | undefined)?.parallel;
  if (raw === undefined || diagnostics.some((d) => d.severity === "error")) return { diagnostics };

  const reject = (message: string) => {
    diagnostics.push({
      severity: "error",
      code: "INVALID_PARALLEL_STAGES",
      message: `'${DEEPFACTORY_EXTENSION}.parallel' on ${where}: ${message}`,
      file: "factory.yaml",
    });
  };
  const isNameList = (list: unknown): list is string[] =>
    Array.isArray(list) && list.length >= 2 && list.every((name) => typeof name === "string");
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(isNameList)) {
    reject("must be a list of lists, each with the names of at least two stages, such as [[backend, frontend]].");
    return { diagnostics };
  }

  const listed = raw.flat();
  for (const name of new Set(listed)) {
    if (!stages[name]) reject(`'${name}' isn't a stage of this level.`);
    if (listed.indexOf(name) !== listed.lastIndexOf(name)) reject(`'${name}' is listed more than once.`);
    if (hasParallelInside(stages[name])) {
      reject(`'${name}' has parallel stages inside it. That isn't supported.`);
    }
  }
  if (diagnostics.some((d) => d.severity === "error")) return { diagnostics };

  for (const list of raw) {
    list.forEach((name, index) => {
      const next = list[index + 1];
      const targets = stages[name]!.to.map((edge) => edge.stage).filter((target) => target !== name);
      if (next !== undefined) {
        const others = targets.filter((target) => target !== next);
        if (!targets.includes(next)) {
          reject(`'${name}' has to go on to '${next}', the next stage in the list.`);
        } else if (others.length > 0) {
          reject(`'${name}' can only go on to '${next}' or back to itself, not to '${others[0]}'.`);
        }
      } else {
        const inside = targets.find((target) => list.includes(target));
        if (inside) reject(`'${name}' can go back to itself, but not to '${inside}', which runs at the same time.`);
        if (targets.length === 0) reject(`'${name}' has to go on to a stage after the list, or to 'end'.`);
      }
      if (index === 0) return;
      const entersHere = (edges: BlueprintEdge[]) => edges.some((edge) => edge.stage === name);
      const source = Object.values(stages).find((stage) => !list.includes(stage.name) && entersHere(stage.to));
      if (source || entersHere(start)) {
        const from = source ? `'${source.name}'` : "the start";
        reject(`${from} can't go to '${name}'. It has to go to '${list[0]}', the first stage in the list.`);
      }
    });
  }
  if (diagnostics.some((d) => d.severity === "error")) return { diagnostics };
  return { parallel: raw, diagnostics };
}
