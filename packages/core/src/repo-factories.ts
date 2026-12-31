import {
  getRepoKey,
  type CodeForgeAdapter,
  type FactorySource,
  type FactorySourceFile,
  type RepoIdentity,
  type RunRepoSpec,
} from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  buildRepoFactoryLimits,
  cleanText,
  type RepoFactoryLimits,
  type RepoFactorySettings,
} from "./repo-factory-limits.ts";
import {
  isSafePathPart,
  REPO_FACTORY_FOLDER,
  RepoFactoryReader,
  RepoFactoryReadError,
  type RepoFactoryResult,
} from "./repo-factory-reader.ts";
import type { RepoSecretStore } from "./repo-secrets.ts";
import { findRepo } from "./repo-spec.ts";

/** Whose factory a new run or task uses: the repo's own, or the server's. */
export type FactoryChoice = "repo" | "server";

type RepoFactoryReading =
  | { kind: "unreadable"; repo: RepoIdentity; problems: string[] }
  | (RepoFactoryResult & { repo: RepoIdentity });

export type RepoFactoryCheck =
  | { kind: "off"; reason: string }
  /** The address isn't on a code host that the server knows, so nobody can say which repo it is. */
  | { kind: "unknown-repo" }
  | RepoFactoryReading;

/** Why a run can't start with the factory that was asked for. */
export class RepoFactoryRefusedError extends Error {
  override readonly name = "RepoFactoryRefusedError";

  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super([message, ...problems.map((problem) => `- ${problem}`)].join("\n"));
  }
}

export interface RepoFactoriesOptions {
  forges: Record<string, CodeForgeAdapter>;
  /** Agent CLIs the server can start. */
  agents: readonly string[];
  secrets: RepoSecretStore;
  settings?: RepoFactorySettings;
  /** The most the server gives one run's sandbox. */
  size?: Partial<Pick<RepoFactoryLimits, "vcpus" | "memoryGb">>;
  /** Set when this server can't hold a repo's factory to its limits. */
  offReason?: string;
  reader?: RepoFactoryReader;
}

export interface ChosenFactory {
  /** Where the code comes from, with an address that can only mean the repo that was checked. */
  repo?: RunRepoSpec;
  /** Missing for the server's own factory. */
  factory?: CompiledFactory;
  factoryFiles?: FactorySourceFile[];
  definitionSource?: FactorySource;
}

const NAME_KEPT_MS = 10 * 60_000;
const MAX_NAMES = 500;

/** Decides whether a run uses the factory in its repo, and reads that factory. */
export class RepoFactories {
  readonly secrets: RepoSecretStore;
  readonly offReason?: string;
  private readonly forges: Record<string, CodeForgeAdapter>;
  private readonly agents: readonly string[];
  private readonly settings?: RepoFactorySettings;
  private readonly reader: RepoFactoryReader;
  private readonly names = new Map<string, { repo: RepoIdentity; until: number }>();

  constructor(private readonly options: RepoFactoriesOptions) {
    this.secrets = options.secrets;
    this.offReason = options.offReason;
    this.forges = options.forges;
    this.agents = options.agents;
    this.settings = options.settings;
    this.reader = options.reader ?? new RepoFactoryReader();
  }

  /**
   * The same, for a server that only lets repos bring their own factory if people sign in. That's
   * only about starting something: what a server accepted carries on in any process that has the
   * sandboxes for it.
   */
  withSignIn(isOn: boolean): RepoFactories {
    if (isOn || this.offReason) return this;
    return new RepoFactories({
      ...this.options,
      offReason: "Repos can only bring their own factory when people sign in. Remove DEEPFACTORY_AUTH_ENABLED=false.",
    });
  }

  get forgeNames(): string[] {
    return Object.keys(this.forges);
  }

  getForge(codeForge: string): CodeForgeAdapter | undefined {
    return Object.hasOwn(this.forges, codeForge) ? this.forges[codeForge] : undefined;
  }

  identify(spec: RunRepoSpec): RepoIdentity | null {
    return identifyRepo(spec, this.forges);
  }

  getLimits(
    repo: RepoIdentity,
    serverFactory: CompiledFactory | undefined,
  ): RepoFactoryLimits {
    const forge = this.forges[repo.codeForge];
    if (!forge) {
      throw new RepoFactoryRefusedError(`Code host "${repo.codeForge}" isn't configured on this server.`);
    }
    return buildRepoFactoryLimits({
      agents: this.agents,
      cloneUrl: forge.getCloneUrl(repo.owner, repo.name),
      serverFactory,
      secrets: this.secrets.list(repo),
      settings: this.settings,
      size: this.options.size,
    });
  }

  /** Looks at a repo without starting anything. `serverFactory` is trusted. */
  async check(spec: RunRepoSpec, serverFactory: CompiledFactory | undefined): Promise<RepoFactoryCheck> {
    if (this.offReason) return { kind: "off", reason: this.offReason };
    const repo = identifyRepo(spec, this.forges);
    return repo ? this.read(repo, serverFactory, { codeBranch: spec.baseBranch }) : { kind: "unknown-repo" };
  }

  /**
   * Reads a repo's factory, even where repos can't run their own. `branch` is the one to read it
   * from, by default the only one that counts. `codeBranch` only has to exist.
   */
  async read(
    asked: RepoIdentity,
    serverFactory: CompiledFactory | undefined,
    { branch, codeBranch }: { branch?: string; codeBranch?: string } = {},
  ): Promise<RepoFactoryReading> {
    const repo = await this.findCurrentName(asked);
    const { owner, name } = repo;
    const forge = this.forges[repo.codeForge]!;
    try {
      const result = await this.reader.read({
        forge,
        owner,
        name,
        ...(branch ? { branch } : {}),
        limits: buildRepoFactoryLimits({
          agents: this.agents,
          cloneUrl: forge.getCloneUrl(owner, name),
          serverFactory,
          secrets: this.secrets.list(repo),
          settings: this.settings,
          size: this.options.size,
        }),
      });
      const wanted = codeBranch?.trim();
      if (wanted && result.kind !== "no-branch" && wanted !== result.branch) {
        const exists = await this.reader.hasBranch({ forge, owner, name, branch: wanted });
        if (!exists) return { kind: "no-branch", branch: cleanText(wanted), repo };
      }
      return { ...result, repo };
    } catch (error) {
      if (!(error instanceof RepoFactoryReadError)) throw error;
      return { kind: "unreadable", repo, problems: [error.message] };
    }
  }

  /**
   * A renamed repo still answers to its old name, but has one set of limits and secrets. If the host
   * doesn't say what it's called, the name that was asked for has to do: it can only be a repo that
   * the server reads anyway.
   */
  async findCurrentName(asked: RepoIdentity): Promise<RepoIdentity> {
    const { codeForge, owner, name } = asked;
    if (![...owner.split("/"), name].every(isSafePathPart)) return asked;
    const key = getRepoKey(asked);
    const known = this.names.get(key);
    if (known && known.until > Date.now()) return known.repo;

    const found = await this.forges[codeForge]
      ?.getRepoName?.(owner, name, { factoryName: "repo-factory", purpose: "worker" })
      .catch(() => null);
    if (!found) return asked;
    const repo = { codeForge, ...found };
    this.names.delete(key);
    this.names.set(key, { repo, until: Date.now() + NAME_KEPT_MS });
    if (this.names.size > MAX_NAMES) this.names.delete(this.names.keys().next().value!);
    return repo;
  }

  /**
   * Picks the factory for something new. Without a `choice`, that's the repo's own if it has one.
   * It never falls back to the server's factory when the repo's own can't run.
   */
  async choose(
    spec: RunRepoSpec | undefined,
    choice: FactoryChoice | undefined,
    serverFactory: CompiledFactory | undefined,
  ): Promise<ChosenFactory> {
    if (!spec) {
      if (choice === "repo") throw new RepoFactoryRefusedError("Choose a repo to use its own factory.");
      return {};
    }
    const found = await this.check(spec, serverFactory);
    const mustBeRepo = choice === "repo";
    if (found.kind === "off") {
      if (mustBeRepo) throw new RepoFactoryRefusedError(found.reason);
      return { repo: spec };
    }
    if (found.kind === "unknown-repo") {
      if (mustBeRepo) {
        throw new RepoFactoryRefusedError("This address isn't on a code host that the server knows.");
      }
      return { repo: spec };
    }

    const label = `${found.repo.owner}/${found.repo.name}`;
    if (found.kind === "no-branch") {
      throw new RepoFactoryRefusedError(
        found.branch ? `${label} has no branch called ${found.branch}.` : `${label} is empty.`,
      );
    }
    if (choice === "server") {
      const baseBranch = spec.baseBranch?.trim() || ("branch" in found ? found.branch : undefined);
      return { repo: { ...spec, ...(baseBranch ? { baseBranch } : {}) } };
    }
    if (found.kind === "unreadable") {
      throw new RepoFactoryRefusedError(`The factory in ${label} couldn't be read.`, found.problems);
    }
    if (found.kind === "invalid") {
      throw new RepoFactoryRefusedError(`The factory in ${label} can't run here.`, found.problems);
    }

    const baseBranch = spec.baseBranch?.trim() || found.branch;
    if (found.kind === "none") {
      if (mustBeRepo) throw new RepoFactoryRefusedError(`${label} has no ${REPO_FACTORY_FOLDER}/factory.yaml.`);
      return { repo: { ...spec, baseBranch } };
    }
    const { cloneUrl: _cloneUrl, ...rest } = spec;
    return {
      repo: { ...rest, ...found.repo, baseBranch },
      factory: found.factory,
      factoryFiles: found.files,
      definitionSource: { ...found.repo, branch: found.branch, commit: found.commit },
    };
  }
}

/**
 * Works out which repo a run clones. A clone address wins over an owner and name, as it does when
 * the run starts, so nobody can name one repo and bring another one's code. An SSH address isn't
 * recognised, because the server reads factories with its token and might not get in that way.
 */
export function identifyRepo(
  spec: RunRepoSpec,
  forges: Record<string, CodeForgeAdapter>,
): RepoIdentity | null {
  const cloneUrl = spec.cloneUrl?.trim();
  if (cloneUrl) {
    const found = findRepo(cloneUrl, Object.values(forges));
    if (!found) return null;
    // `findRepo` leaves these parts out, and they can lead to another server.
    const known = URL.parse(forges[found.codeForge]!.getCloneUrl(found.owner, found.name));
    const given = URL.parse(cloneUrl);
    const isSamePlace = given && known && given.host === known.host && !given.search && !given.hash;
    return isSamePlace && /^(file|https?):$/.test(given.protocol) ? found : null;
  }

  const codeForge = spec.codeForge ?? "github";
  const forge = Object.hasOwn(forges, codeForge) ? forges[codeForge] : undefined;
  const owner = spec.owner?.trim();
  const name = spec.name?.trim();
  if (!forge || !owner || !name) return null;
  const typed = { codeForge: forge.forge, owner, name };
  try {
    // Some hosts add to the owner or leave parts out, so go by the address that gets cloned.
    return findRepo(forge.getCloneUrl(owner, name), [forge]) ?? typed;
  } catch {
    return typed;
  }
}
