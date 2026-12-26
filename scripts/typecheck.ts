/**
 * Runs every workspace TypeScript target concurrently with prefixed output per target.
 *
 * Independent targets (`root`, `demo`, `site`, and `web`) start together. Inside `web`,
 * `next typegen` runs first, then `tsconfig.json` and `tsconfig.test.json` run concurrently.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const WEB = join(ROOT, "apps/web");

export interface TypecheckStep {
  name: string;
  command: string[];
  cwd: string;
}

export interface TypecheckResult {
  name: string;
  exitCode: number;
  durationMs: number;
  output: string;
}

function resolveBin(name: string, preferredDir: string): string {
  const local = join(preferredDir, "node_modules/.bin", name);
  return existsSync(local) ? local : join(ROOT, "node_modules/.bin", name);
}

export function formatPrefixed(name: string, text: string): string {
  const trimmed = text.replace(/\r?\n$/, "");
  if (!trimmed) return "";
  return trimmed
    .split(/\r?\n/)
    .map((line) => `[${name}] ${line}`)
    .join("\n");
}

export async function runStep(step: TypecheckStep): Promise<TypecheckResult> {
  const start = performance.now();
  const proc = Bun.spawn(step.command, {
    cwd: step.cwd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
  return {
    name: step.name,
    exitCode,
    durationMs: Math.round(performance.now() - start),
    output,
  };
}

export async function runWebTypecheck(): Promise<TypecheckResult[]> {
  const nextBin = resolveBin("next", WEB);
  const tscBin = resolveBin("tsc", WEB);
  const typegen = await runStep({
    name: "web:typegen",
    command: [nextBin, "typegen"],
    cwd: WEB,
  });
  if (typegen.exitCode !== 0) return [typegen];
  const checks = await Promise.all([
    runStep({
      name: "web:app",
      command: [tscBin, "--noEmit", "-p", "tsconfig.json"],
      cwd: WEB,
    }),
    runStep({
      name: "web:test",
      command: [tscBin, "--noEmit", "-p", "tsconfig.test.json"],
      cwd: WEB,
    }),
  ]);
  return [typegen, ...checks];
}

export async function runAllTypechecks(
  tasks: Array<() => Promise<TypecheckResult | TypecheckResult[]>>,
  io: {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
  } = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<{ passed: boolean; results: TypecheckResult[] }> {
  const nested = await Promise.all(tasks.map((task) => task()));
  const results = nested.flat();
  let passed = true;

  for (const result of results) {
    const seconds = (result.durationMs / 1000).toFixed(2);
    if (result.exitCode !== 0) {
      passed = false;
      const prefixed = formatPrefixed(result.name, result.output);
      if (prefixed) io.stderr(`${prefixed}\n`);
      io.stderr(`[${result.name}] failed with exit code ${result.exitCode} (${seconds}s)\n`);
    } else {
      io.stdout(`✓ ${result.name} (${seconds}s)\n`);
    }
  }

  return { passed, results };
}

if (import.meta.main) {
  const rootTsc = resolveBin("tsc", ROOT);
  const { passed } = await runAllTypechecks([
    () => runStep({ name: "root", command: [rootTsc, "--noEmit", "-p", "tsconfig.json"], cwd: ROOT }),
    () => runStep({ name: "demo", command: [rootTsc, "--noEmit", "-p", "demo/tsconfig.json"], cwd: ROOT }),
    () => runStep({ name: "site", command: [rootTsc, "--noEmit", "-p", "apps/site/tsconfig.json"], cwd: ROOT }),
    () => runWebTypecheck(),
  ]);
  if (!passed) process.exit(1);
}
