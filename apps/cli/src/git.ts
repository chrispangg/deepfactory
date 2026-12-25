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
