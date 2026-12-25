import type { FactoryInfo, RepoFactoryCheck, RunRepoSpec } from "@/types/api";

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
  /** The same where repos bring their own factory. Empty means the repo's default branch. */
  baseBranch: string;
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
  factory?: FactoryChoice;
  triggerSource: "web";
}

export type FactoryChoice = "repo" | "server";

/** What the page learned about the chosen repo, on a server where repos bring their own factory. */
export interface RepoFactoryState {
  isChecking: boolean;
  check?: RepoFactoryCheck;
  /** Set once someone chose the server's factory because the repo's own can't run. */
  usesServer: boolean;
}

export type StartBlueprintPayload = Pick<StartRunPayload, "prompt" | "repo" | "factory" | "triggerSource">;

export const DEFAULT_RUN_OPTIONS: RunOptions = {
  mode: "agent",
  repo: NO_REPO,
  otherRepo: "",
  openPr: false,
  prReady: false,
  branch: "main",
  baseBranch: "",
  harness: "",
  worker: "",
  model: "",
  runner: "",
};

/** Reads remembered choices, dropping any the factory or server no longer offers. */
export function parseRunOptions(
  raw: string | null,
  factory: FactoryInfo,
  agentTypes: string[],
): RunOptions {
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
    baseBranch: text("baseBranch"),
    harness: oneOf("harness", agentTypes),
    worker: oneOf("worker", Object.keys(factory.workers)),
    model: text("model"),
    runner: oneOf("runner", Object.keys(factory.runners)),
  };
}

/** `own` is set where repos bring their own factory. The server then knows the default branch. */
export function buildRepoSpec(
  options: RunOptions,
  factory: FactoryInfo,
  own?: RepoFactoryState,
): RunRepoSpec | undefined {
  const baseBranch = own ? options.baseBranch.trim() : options.branch.trim() || "main";
  const delivery = {
    ...(baseBranch ? { baseBranch } : {}),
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

/** The factory the page showed. The server's own default would be the same, but it may have changed. */
function chooseFactory(own: RepoFactoryState | undefined): { factory?: FactoryChoice } {
  if (!own) return {};
  return { factory: own.check?.kind === "ok" ? "repo" : "server" };
}

/** Why a run can't start with the chosen repo yet. */
export function isBlocked({ isChecking, check, usesServer }: RepoFactoryState): boolean {
  if (isChecking || !check || check.kind === "no-branch") return true;
  return (check.kind === "invalid" || check.kind === "unreadable") && !usesServer;
}

export function buildStartPayload(
  prompt: string,
  options: RunOptions,
  factory: FactoryInfo,
  own?: RepoFactoryState,
): StartRunPayload {
  const repo = buildRepoSpec(options, factory, own);
  return {
    prompt: prompt.trim(),
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.model.trim() ? { model: options.model.trim() } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
    ...(repo ? { repo, ...chooseFactory(own) } : {}),
    triggerSource: "web",
  };
}

/** Leaves out the agent settings, because each stage brings its own. */
export function buildBlueprintPayload(
  prompt: string,
  options: RunOptions,
  factory: FactoryInfo,
  own?: RepoFactoryState,
): StartBlueprintPayload {
  const repo = buildRepoSpec(options, factory, own);
  return { prompt: prompt.trim(), ...(repo ? { repo, ...chooseFactory(own) } : {}), triggerSource: "web" };
}

/** How many choices behind "Options" differ from the defaults, so remembered ones aren't hidden. */
export function countChangedOptions(options: RunOptions, own?: RepoFactoryState): number {
  const agentOptions = [options.harness, options.worker, options.model.trim(), options.runner];
  const changed = options.mode === "agent" ? agentOptions.filter(Boolean).length : 0;
  if (options.repo === NO_REPO) return changed;
  // With `own`, the branch is next to the repo and not behind "Options".
  const branch = own ? "" : options.branch.trim();
  return changed + Number(Boolean(branch && branch !== "main")) + Number(options.openPr && options.prReady);
}
