import { canAsk } from "./ask.ts";
import { CliError } from "./cli-error.ts";

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** The options keep a downloaded folder from running programs through its settings. */
export function runGit(args: string[]): GitResult {
  const command = ["git", "--no-pager", "-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit", ...args];
  let done: Bun.SyncSubprocess<"pipe", "pipe">;
  try {
    done = Bun.spawnSync(command, {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...(canAsk() ? {} : { GIT_TERMINAL_PROMPT: "0" }) },
    });
  } catch {
    throw new CliError("Git isn't installed, and this command needs it.");
  }
  return { exitCode: done.exitCode ?? 128, stdout: done.stdout.toString(), stderr: done.stderr.toString().trim() };
}

/** What Git prints, or undefined if it fails. */
export function readGit(...args: string[]): string | undefined {
  const { exitCode, stdout } = runGit(args);
  return exitCode === 0 ? stdout.trim() : undefined;
}

export function isInRepo(): boolean {
  return runGit(["rev-parse", "--git-dir"]).exitCode === 0;
}

const findRepoProblem = () => {
  const { exitCode, stderr } = runGit(["rev-parse", "--git-dir"]);
  return exitCode === 0 ? undefined : stderr.replace(/[^\P{Cc}\n\t]/gu, "");
};

/** Stops if another user owns the repo, because Git then leaves out the repo's own settings without saying so. */
export function requireOwnRepo(): void {
  const problem = findRepoProblem();
  // Git's advice names this setting. In a container, following it is lost once the container ends.
  if (!problem?.includes("safe.directory")) return;
  throw new CliError(`Git can't use this repo:\n${problem}\n\nIn a container, add this to 'docker run' instead: --user "$(id -u):$(id -g)"`);
}

/** Stops with the reason if Git can't use this folder. `whatToDo` is for a folder that isn't in a repo. */
export function requireRepo(whatToDo: string): void {
  requireOwnRepo();
  const problem = findRepoProblem();
  if (!problem) return;
  throw new CliError(
    problem.includes("not a git repository") ? `This folder isn't a Git repo. ${whatToDo}` : `Git can't use this repo:\n${problem}`,
  );
}
