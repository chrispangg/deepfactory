import type { BlueprintGraphPayload } from "../src/types/api";

export const MERGE = "merge:backend+frontend+emails";

const leaf = (id: string, scopePath: string[], gate = false) => ({
  id,
  label: id,
  kind: "leaf" as const,
  scopePath,
  gates: gate ? [{ name: "signoff", prompt: "Is it safe?", outputs: "" }] : [],
});
const group = (id: string, scopePath: string[] = []) => ({ ...leaf(id, scopePath), kind: "scope" as const });

/**
 * plan, then build, where backend (migration, api), frontend (page, check) and emails run at the
 * same time before integrate, then ship. Check can go back to page, and integrate to all three.
 */
export const PARALLEL_GRAPH: BlueprintGraphPayload = {
  rootWorker: "foreman",
  nodes: [
    leaf("plan", []),
    group("build"),
    group("backend", ["build"]),
    leaf("migration", ["build", "backend"], true),
    leaf("api", ["build", "backend"]),
    group("frontend", ["build"]),
    leaf("page", ["build", "frontend"]),
    leaf("check", ["build", "frontend"], true),
    leaf("emails", ["build"]),
    { ...leaf(MERGE, ["build"]), label: "Merge", kind: "merge", merges: ["backend", "frontend", "emails"] },
    leaf("integrate", ["build"]),
    leaf("ship", []),
  ],
  edges: [
    "plan>build",
    "build>backend",
    "backend>migration",
    "build>frontend",
    "frontend>page",
    "build>emails",
    "migration>api",
    "page>check",
    "check>page",
    `api>${MERGE}`,
    `check>${MERGE}`,
    `emails>${MERGE}`,
    `${MERGE}>integrate`,
    "integrate>backend",
    "integrate>frontend",
    "integrate>emails",
    "integrate>ship",
  ].map((id) => {
    const [source, target] = id.split(">") as [string, string];
    return { id, source, target, conditional: false };
  }),
};

export const scopeOf = (name: string) =>
  PARALLEL_GRAPH.nodes.find(({ id }) => id === name)?.scopePath ?? [];
