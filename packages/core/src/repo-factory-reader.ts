import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CodeForgeAdapter, FactorySourceFile } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import { collectFactorySourceFiles } from "./platform-api.ts";
import { cleanText, confineRepoFactory, type RepoFactoryLimits } from "./repo-factory-limits.ts";

/** The folder in a repo that holds its factory. */
export const REPO_FACTORY_FOLDER = "factory";

export interface RepoFactoryRequest {
  forge: CodeForgeAdapter;
  owner: string;
  name: string;
  /** Defaults to the repo's default branch, the only one whose factory runs may use. */
  branch?: string;
  limits: RepoFactoryLimits;
}

export type RepoFactoryResult =
  | {
      kind: "ok";
      commit: string;
      branch: string;
      /** Already checked against the limits. Run this copy. */
      factory: CompiledFactory;
      /** Read-only source files from `factory/` at `commit`. */
      files: FactorySourceFile[];
      /** What was lowered or left out. */
      notices: string[];
    }
  | { kind: "none"; commit: string; branch: string }
  | { kind: "invalid"; commit: string; branch: string; problems: string[] }
  | { kind: "no-branch"; branch?: string };

/** The repo couldn't be read at all, for example because of its address, the network or access. */
export class RepoFactoryReadError extends Error {
  override readonly name = "RepoFactoryReadError";
}

type Loaded =
  | { kind: "compiled"; factory: CompiledFactory; files: FactorySourceFile[] }
  | { kind: "none" }
  | { kind: "invalid"; problems: string[]; isTemporary?: boolean };

interface CommandResult {
  isOk: boolean;
  stdout: Buffer;
  stderr: string;
  stopped?: "time" | "size";
}

interface CommandOptions {
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

/** What the CLI is started with to run `repo-factory-compile.ts`, when it's built as one file. */
export const COMPILE_REPO_FACTORY = "compile-repo-factory";

const MB = 1024 * 1024;
const MAX_CACHED = 20;
const MAX_TREE_DOWNLOAD_BYTES = 256 * MB;
const MAX_COMPILED_BYTES = 8 * MB;
const MAX_PATH_BYTES = 1024;
/** Needed to reach a git host through a company's proxy or certificate. Nothing else is passed on. */
const NETWORK_VARIABLES = [
  "ALL_PROXY",
  "GIT_SSL_CAINFO",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

/**
 * Reads a repo's `factory/` folder at one commit, without a sandbox or a checkout, and checks it
 * against the limits. The repo's author may be hostile.
 */
export class RepoFactoryReader {
  private readonly cache = new Map<string, Promise<Loaded>>();
  private readonly gitTimeoutMs: number;
  private readonly compileTimeoutMs: number;

  constructor(options: { gitTimeoutMs?: number; compileTimeoutMs?: number } = {}) {
    this.gitTimeoutMs = options.gitTimeoutMs ?? 60_000;
    this.compileTimeoutMs = options.compileTimeoutMs ?? 10_000;
  }

  async read(request: RepoFactoryRequest): Promise<RepoFactoryResult> {
    const { forge, owner, name, limits } = request;
    const { url, env, label } = await this.connect(request);
    const tip = await this.findCommit({ url, env, label, branch: request.branch });
    if (!tip) return { kind: "no-branch", ...(request.branch ? { branch: request.branch } : {}) };

    // Asking the host for the branch first means access is checked every time, even for a cached
    // factory. The limits aren't part of the key, because they can change while the server runs.
    const key = JSON.stringify([url, tip.commit, limits.files, limits.bytes]);
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.load({ url, env, label, commit: tip.commit, limits });
      this.cache.set(key, pending);
      const forget = () => this.cache.delete(key);
      pending.then((loaded) => {
        if (loaded.kind === "invalid" && loaded.isTemporary) forget();
      }, forget);
      if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    }
    const loaded = await pending;
    if (loaded.kind === "none") return { kind: "none", ...tip };
    if (loaded.kind === "invalid") return { kind: "invalid", ...tip, problems: loaded.problems };

    const confined = confineRepoFactory(
      loaded.factory,
      { codeForge: forge.forge, owner, name },
      limits,
    );
    return confined.ok
      ? { kind: "ok", ...tip, factory: confined.factory, files: loaded.files, notices: confined.notices }
      : { kind: "invalid", ...tip, problems: confined.problems };
  }

  async hasBranch(request: Omit<RepoFactoryRequest, "limits"> & { branch: string }): Promise<boolean> {
    return (await this.findCommit({ ...(await this.connect(request)), branch: request.branch })) !== null;
  }

  private async connect({ forge, owner, name }: Pick<RepoFactoryRequest, "forge" | "owner" | "name">) {
    const label = `${owner}/${name}`;
    if (![...owner.split("/"), name].every(isSafePathPart)) {
      throw new RepoFactoryReadError(`"${cleanText(label)}" isn't a repo name.`);
    }
    let url: string;
    try {
      url = forge.getCloneUrl(owner, name);
    } catch (error) {
      throw new RepoFactoryReadError((error as Error).message);
    }
    const headers = await forge.resolveGitAuthHeaders({
      factoryName: "repo-factory",
      purpose: "worker",
    });
    return { url, env: buildRepoGitEnv(url, headers), label };
  }

  private async findCommit(request: {
    url: string;
    env: Record<string, string>;
    label: string;
    branch?: string;
  }): Promise<{ commit: string; branch: string } | null> {
    const { branch } = request;
    const wanted = branch === undefined ? "HEAD" : `refs/heads/${branch}`;
    if (wanted.includes("\0")) return null;
    const listed = await this.git(
      ["ls-remote", "--symref", "--", request.url, wanted],
      { cwd: tmpdir(), env: request.env, maxOutputBytes: MB },
    );
    if (!listed.isOk) throw describeGitFailure(request.label, listed);

    // `wanted` is a pattern to git, so only an exact match counts.
    const lines = listed.stdout.toString().split("\n").map((line) => line.split("\t"));
    const commit = lines.find(([value, ref]) => ref === wanted && !value!.startsWith("ref: "))?.[0];
    if (!commit) return null;
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new RepoFactoryReadError(`${request.label} uses a kind of commit id that isn't supported.`);
    }
    const head = lines.find(([value, ref]) => ref === "HEAD" && value!.startsWith("ref: "))?.[0];
    return { commit, branch: branch ?? head?.replace("ref: refs/heads/", "") ?? "HEAD" };
  }

  private async load(request: {
    url: string;
    env: Record<string, string>;
    label: string;
    commit: string;
    limits: RepoFactoryLimits;
  }): Promise<Loaded> {
    const { url, env, label, commit, limits } = request;
    const scratch = mkdtempSync(join(tmpdir(), "deepfactory-repo-factory-"));
    try {
      const repo = join(scratch, "repo.git");
      mkdirSync(repo);
      const remote = { cwd: repo, env };
      // Local commands may not download a missing file by themselves. It would skip the size limit.
      const local = { cwd: repo, env: { ...env, GIT_ALLOW_PROTOCOL: "none" } };
      const setup = [
        ["init", "--quiet", "--bare"],
        ["config", "remote.origin.url", url],
        ["config", "remote.origin.promisor", "true"],
        ["config", "remote.origin.partialclonefilter", "blob:none"],
        // Keeps each download in one file, so the size limit covers all of it.
        ["config", "fetch.unpackLimit", "1"],
      ];
      for (const args of setup) {
        const done = await this.git(args, local);
        if (!done.isOk) throw describeGitFailure(label, done);
      }

      // Folders and names only. The files come later, once we know there aren't too many.
      const fetched = await this.git(
        ["fetch", "--quiet", "--depth=1", "--filter=blob:none", "--no-tags", "origin", commit],
        { ...remote, maxFileBytes: MAX_TREE_DOWNLOAD_BYTES },
      );
      if (isTooLarge(fetched)) {
        throw new RepoFactoryReadError(`${label} is too large to read a factory from.`);
      }
      if (!fetched.isOk) throw describeGitFailure(label, fetched);

      const listed = await this.git(
        ["ls-tree", "-r", "-z", commit, "--", `${REPO_FACTORY_FOLDER}/`],
        { ...local, maxOutputBytes: limits.files * MAX_PATH_BYTES },
      );
      const tooMany = `The folder has more than ${limits.files} files.`;
      if (listed.stopped === "size") return invalid(tooMany);
      if (!listed.isOk) throw describeGitFailure(label, listed);
      const entries = listed.stdout
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf("\t");
          const [mode, , id] = line.slice(0, tab).split(" ");
          return { mode: mode!, id: id!, path: line.slice(tab + 1 + REPO_FACTORY_FOLDER.length + 1) };
        });
      if (!entries.some(({ path }) => path === "factory.yaml")) return { kind: "none" };
      if (entries.length > limits.files) return invalid(tooMany);
      const links = entries.filter(({ mode }) => mode !== "100644" && mode !== "100755");
      if (links.length > 0) {
        return invalid(...links.map(({ path }) => `${path}: links and submodules aren't allowed.`));
      }
      const unsafe = entries.filter(
        ({ path }) => !path.split("/").every((part) => isSafePathPart(part) && !isBuiltInName(part)),
      );
      if (unsafe.length > 0) {
        return invalid(...unsafe.map(({ path }) => `${path}: this file name isn't allowed.`));
      }

      const tooBig = `The folder is over ${Math.round((limits.bytes / MB) * 10) / 10} MB.`;
      const ids = `${entries.map(({ id }) => id).join("\n")}\n`;
      const readSizes = async (): Promise<number[] | null> => {
        const checked = await this.git(["cat-file", "--batch-check=%(objectsize)"], {
          ...local,
          stdin: ids,
        });
        const sizes = checked.stdout.toString().trim().split("\n");
        const isComplete = sizes.length === entries.length && sizes.every((size) => /^\d+$/.test(size));
        return checked.isOk && isComplete ? sizes.map(Number) : null;
      };
      // A host without partial fetches has already sent the files.
      let sizes = await readSizes();
      if (!sizes) {
        const files = await this.git(
          [
            "-c",
            "fetch.negotiationAlgorithm=noop",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--stdin",
            "origin",
          ],
          { ...remote, stdin: ids, maxFileBytes: limits.bytes * 2 },
        );
        if (isTooLarge(files)) return invalid(tooBig);
        if (!files.isOk) throw describeGitFailure(label, files);
        sizes = await readSizes();
        if (!sizes) throw new RepoFactoryReadError(`${label} didn't send all of its factory files.`);
      }
      const total = sizes.reduce((sum, size) => sum + size, 0);
      if (total > limits.bytes) return invalid(tooBig);

      const contents = await this.git(["cat-file", "--batch"], {
        ...local,
        stdin: ids,
        maxOutputBytes: total + entries.length * 100,
      });
      if (!contents.isOk) throw describeGitFailure(label, contents);
      const folder = join(scratch, REPO_FACTORY_FOLDER);
      let offset = 0;
      for (const [index, { path }] of entries.entries()) {
        const start = contents.stdout.indexOf("\n", offset) + 1;
        const end = start + sizes[index]!;
        try {
          mkdirSync(dirname(join(folder, path)), { recursive: true });
          writeFileSync(join(folder, path), contents.stdout.subarray(start, end), { flag: "wx" });
        } catch {
          return invalid(`${path}: this file couldn't be saved. Another one may have the same name.`);
        }
        offset = end + 1;
      }
      const compiled = await this.compile(scratch, folder);
      if (compiled.kind !== "compiled") return compiled;
      return {
        kind: "compiled",
        factory: compiled.factory,
        files: collectFactorySourceFiles(folder, compiled.factory),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Runs outside the repo's folder, because Bun loads `.env` and `bunfig.toml` from where it starts. */
  private compile(
    cwd: string,
    folder: string,
  ): Promise<
    | { kind: "compiled"; factory: CompiledFactory }
    | { kind: "invalid"; problems: string[]; isTemporary?: boolean }
  > {
    return compileRepoFactoryFolder(cwd, folder, this.compileTimeoutMs);
  }

  private git(
    args: string[],
    options: Omit<CommandOptions, "timeoutMs" | "maxOutputBytes"> & {
      maxOutputBytes?: number;
      /** The largest file git may write, which limits what it downloads. */
      maxFileBytes?: number;
    },
  ): Promise<CommandResult> {
    const { maxFileBytes, maxOutputBytes = MB, ...rest } = options;
    const command =
      maxFileBytes === undefined
        ? ["git", ...args]
        : [
            "sh",
            "-c",
            // Without the signal, git gets a "File too large" error that it reports.
            'trap "" XFSZ && ulimit -f "$1" && shift && exec "$@"',
            "sh",
            // `sh` counts in blocks of 512 bytes.
            String(Math.ceil(maxFileBytes / 512)),
            "git",
            ...args,
          ];
    return runCommand(command, { ...rest, maxOutputBytes, timeoutMs: this.gitTimeoutMs });
  }
}

/**
 * Compiles one factory folder in an isolated child process with no server environment variables
 * and bounded time/output. Shared by reading and validating repo-factory edits.
 */
export async function compileRepoFactoryFolder(
  cwd: string,
  folder: string,
  compileTimeoutMs = 10_000,
): Promise<
  | { kind: "compiled"; factory: CompiledFactory }
  | { kind: "invalid"; problems: string[]; isTemporary?: boolean }
> {
  const compiled = await runCommand(
    // Built as one file, the CLI is also the only program that can run this.
    Bun.isStandaloneExecutable
      ? [process.execPath, COMPILE_REPO_FACTORY, folder]
      : [process.execPath, join(import.meta.dir, "repo-factory-compile.ts"), folder],
    { cwd, env: {}, timeoutMs: compileTimeoutMs, maxOutputBytes: MAX_COMPILED_BYTES },
  );
  if (compiled.stopped === "time") {
    const seconds = compileTimeoutMs / 1000;
    return { ...invalid(`Reading the factory took longer than ${seconds} seconds.`), isTemporary: true };
  }
  if (compiled.stopped === "size") return invalid("The factory is too large once it's put together.");
  if (!compiled.isOk) return invalid("The factory couldn't be read. Check its YAML files.");
  const output = JSON.parse(compiled.stdout.toString()) as
    | { factory: CompiledFactory }
    | { problems: string[] };
  return "factory" in output
    ? { kind: "compiled", factory: output.factory }
    : invalid(...output.problems);
}

function invalid(...problems: string[]): { kind: "invalid"; problems: string[] } {
  return { kind: "invalid", problems: problems.slice(0, 50).map((problem) => cleanText(problem)) };
}

export function isSafePathPart(part: string): boolean {
  return part !== "" && part !== "." && part !== ".." && !/[\\\p{Cc}]/u.test(part);
}

/**
 * Workers, runners and scorers are named after their files. The compiler loses one that is called
 * `__proto__`, so nobody would hear that it was left out.
 */
export function isBuiltInName(part: string): boolean {
  return part.replace(/\.[^.]*$/, "") in Object.prototype;
}

function isTooLarge(result: CommandResult): boolean {
  return !result.isOk && /File too large/i.test(result.stderr);
}

function describeGitFailure(label: string, result: CommandResult): RepoFactoryReadError {
  const detail =
    result.stopped === "time"
      ? "It took too long."
      : cleanText(result.stderr.trim().replace(/\/\/[^/@\s]*@/g, "//"));
  return new RepoFactoryReadError(
    `Couldn't read ${label}. Check the name, and that this server has access. ${detail}`.trim(),
  );
}

/** The token goes in git's environment, so it isn't in the process list or in any file. */
export function buildRepoGitEnv(url: string, headers: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LC_ALL: "C",
    GIT_ALLOW_PROTOCOL: "file:http:https",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of NETWORK_VARIABLES) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  const settings: Array<[string, string]> = [["http.followRedirects", "false"]];
  const { origin, protocol } = new URL(url);
  if (protocol === "https:" || protocol === "http:") {
    for (const [name, value] of Object.entries(headers)) {
      settings.push([`http.${origin}/.extraHeader`, `${name}: ${value}`]);
    }
  }
  settings.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(settings.length);
  return env;
}

async function runCommand(command: string[], options: CommandOptions): Promise<CommandResult> {
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
    // Its own group, so stopping it also stops the helpers git starts.
    detached: true,
  });
  let stopped: CommandResult["stopped"];
  const stop = (reason: "time" | "size") => {
    stopped ??= reason;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  const timer = setTimeout(() => stop("time"), options.timeoutMs);
  try {
    const collect = async (stream: ReadableStream<Uint8Array>, max: number, onFull?: () => void) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (size <= max) chunks.push(chunk);
        else onFull?.();
      }
      return Buffer.concat(chunks);
    };
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(child.stdout, options.maxOutputBytes, () => stop("size")),
      collect(child.stderr, 64 * 1024),
      child.exited,
    ]);
    return {
      isOk: exitCode === 0 && !stopped,
      stdout,
      stderr: stderr.toString(),
      ...(stopped ? { stopped } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}
