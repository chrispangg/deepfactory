import type { FactoryInfo, RunRepoSpec } from "@/types/api";

export const NO_REPO = "none";
export const OTHER_REPO = "other";

/** The prompt box choices, which the browser remembers between runs. */
export interface RunOptions {
  /** One agent does all of it, or it goes through the factory's Blueprint stage by stage. */
  mode: "agent" | "blueprint";
  /** `owner/name` from the factory, `NO_REPO` or `OTHER_REPO`. */
  repo: string;
  otherRepo: string;
  openPr: boolean;
  /** Opens the PR as ready for review instead of as a draft. */
  prReady: boolean;
  branch: string;
  harness: string;
  worker: string;
  model: string;
  runner: string;
}

export interface StartRunPayload {
  prompt: string;
  worker?: string;
  harness?: string;
  model?: string;
  runner?: string;
  repo?: RunRepoSpec;
  triggerSource: "web";
}

export type StartBlueprintPayload = Pick<StartRunPayload, "prompt" | "repo" | "triggerSource">;

export const DEFAULT_RUN_OPTIONS: RunOptions = {
  mode: "agent",
  repo: NO_REPO,
  otherRepo: "",
  openPr: false,
  prReady: false,
  branch: "main",
  harness: "",
  worker: "",
  model: "",
  runner: "",
};

export const HARNESSES = ["claude-code", "codex", "mock"];

/** Reads remembered choices, dropping any the factory no longer offers. */
export function parseRunOptions(raw: string | null, factory: FactoryInfo): RunOptions {
  let saved: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (parsed && typeof parsed === "object") saved = parsed as Record<string, unknown>;
  } catch {
    return DEFAULT_RUN_OPTIONS;
  }
  const text = (key: keyof RunOptions) => {
    const value = saved[key];
    return typeof value === "string" ? value : String(DEFAULT_RUN_OPTIONS[key]);
  };
  const oneOf = (key: keyof RunOptions, allowed: string[]) =>
    allowed.includes(text(key)) ? text(key) : String(DEFAULT_RUN_OPTIONS[key]);

  return {
    mode: saved.mode === "blueprint" ? "blueprint" : "agent",
    repo: oneOf("repo", [OTHER_REPO, ...factory.repositories.map((r) => `${r.owner}/${r.name}`)]),
    otherRepo: text("otherRepo"),
    openPr: saved.openPr === true,
    prReady: saved.prReady === true,
    branch: text("branch"),
    harness: oneOf("harness", HARNESSES),
    worker: oneOf("worker", Object.keys(factory.workers)),
    model: text("model"),
    runner: oneOf("runner", Object.keys(factory.runners)),
  };
}

function buildRepoSpec(options: RunOptions, factory: FactoryInfo): RunRepoSpec | undefined {
  const delivery = {
    baseBranch: options.branch.trim() || "main",
    autoCreatePr: options.openPr,
    prDraft: !options.prReady,
  };
  if (options.repo === OTHER_REPO) {
    const value = options.otherRepo.trim();
    if (!value) return undefined;
    const ownerAndName = value.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
    return ownerAndName
      ? { codeForge: "github", owner: ownerAndName[1], name: ownerAndName[2], ...delivery }
      : { codeForge: "github", cloneUrl: value, ...delivery };
  }
  const repo = factory.repositories.find((r) => `${r.owner}/${r.name}` === options.repo);
  if (!repo) return undefined;
  return {
    codeForge: (repo.codeForge as RunRepoSpec["codeForge"]) ?? "github",
    owner: repo.owner,
    name: repo.name,
    ...delivery,
  };
}

export function buildStartPayload(
  prompt: string,
  options: RunOptions,
  factory: FactoryInfo,
): StartRunPayload {
  const repo = buildRepoSpec(options, factory);
  return {
    prompt: prompt.trim(),
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.model.trim() ? { model: options.model.trim() } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
    ...(repo ? { repo } : {}),
    triggerSource: "web",
  };
}

/** Leaves out the agent settings, because each stage brings its own. */
export function buildBlueprintPayload(
  prompt: string,
  options: RunOptions,
  factory: FactoryInfo,
): StartBlueprintPayload {
  const repo = buildRepoSpec(options, factory);
  return { prompt: prompt.trim(), ...(repo ? { repo } : {}), triggerSource: "web" };
}

/** How many choices behind "Options" differ from the defaults, so remembered ones aren't hidden. */
export function countChangedOptions(options: RunOptions): number {
  const agentOptions = [options.harness, options.worker, options.model.trim(), options.runner];
  const changed = options.mode === "agent" ? agentOptions.filter(Boolean).length : 0;
  if (options.repo === NO_REPO) return changed;
  const branch = options.branch.trim();
  return changed + Number(Boolean(branch && branch !== "main")) + Number(options.openPr && options.prReady);
}
