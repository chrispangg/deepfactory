import { expect } from "bun:test";
import { resolve } from "node:path";

export const CLI = resolve(import.meta.dir, "../src/index.ts");

export interface RunOptions {
  cwd: string;
  /** Where Git's settings and saved servers are. */
  home: string;
  stdin?: string;
  env?: Record<string, string>;
}

export function getEnv({ home, env }: Pick<RunOptions, "home" | "env">): Record<string, string | undefined> {
  const { DEEPFACTORY_SERVER_URL, DEEPFACTORY_API_TOKEN, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, ...rest } = process.env;
  return { ...rest, HOME: home, GIT_CONFIG_NOSYSTEM: "1", TERM: "xterm", ...env };
}

/** Starts the real command, and keeps what it prints as it goes. */
export function startCli(args: string[], options: RunOptions) {
  const proc = Bun.spawn([CLI, ...args], {
    cwd: options.cwd,
    env: getEnv(options),
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = { stdout: "", stderr: "" };
  const collect = async (name: "stdout" | "stderr") => {
    const decoder = new TextDecoder();
    for await (const chunk of proc[name]) output[name] += decoder.decode(chunk, { stream: true });
  };
  const ended = Promise.all([proc.exited, collect("stdout"), collect("stderr")]).then(([code]) => ({ ...output, code }));
  return { output, ended, kill: (signal: NodeJS.Signals) => proc.kill(signal) };
}

export const runCli = (args: string[], options: RunOptions) => startCli(args, options).ended;

/** Runs the command in a real terminal, and types each answer once its question shows. */
export async function runCliInTerminal(
  args: string[],
  answers: Array<[question: string, answer: string]>,
  options: RunOptions,
): Promise<{ screen: string; code: number }> {
  let screen = "";
  let seen = 0;
  const waiting = [...answers];
  const decoder = new TextDecoder();
  const proc = Bun.spawn([CLI, ...args], {
    cwd: options.cwd,
    env: getEnv(options),
    terminal: {
      cols: 200,
      rows: 40,
      data(terminal, data) {
        screen += decoder.decode(data, { stream: true });
        const next = waiting[0];
        if (!next || !screen.slice(seen).includes(next[0])) return;
        seen = screen.length;
        waiting.shift();
        terminal.write(next[1]);
      },
    },
  });
  const code = await proc.exited;
  expect(waiting).toEqual([]);
  return { screen, code };
}
