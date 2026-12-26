/**
 * Builds the CLI as one file that needs neither Bun nor this repo, with the web app inside it.
 *
 *   bun run build:cli                              for this machine, in dist/
 *   bun run build:cli -- --all                     for every system below, packed, with their checksums
 *   bun run build:cli -- --licenses-only <path>    collect web + CLI licenses to <path> and exit
 *   bun run build:cli -- --licenses <path>         reuse pre-collected licenses from <path>
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { COMMAND } from "../src/names.ts";
import { LICENSES_FILE } from "../src/included-files.ts";
import { collectLicenses, isBunLicenseCurrent } from "./licenses.ts";

// Not `darwin-x64`: Bun leaves a signature on it that no longer matches, and macOS may refuse to start it.
const SYSTEMS = ["darwin-arm64", "linux-arm64", "linux-x64"];
const ROOT = resolve(import.meta.dir, "../../..");
const DIST = join(ROOT, "dist");

function run(command: string[]): void {
  const { exitCode, stderr } = Bun.spawnSync(command, { cwd: ROOT, stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${command.slice(0, 2).join(" ")} failed: ${stderr}`);
}

async function runAsync(command: string[], env?: Record<string, string | undefined>): Promise<void> {
  const proc = Bun.spawn(command, {
    cwd: ROOT,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
    throw new Error(`${command.slice(0, 2).join(" ")} failed (exit ${exitCode}): ${detail}`);
  }
}

interface Contents {
  /** The built web app. Its folder has to be called `out`. */
  webApp: string;
  licenses: string;
}

function compileCommand(file: string, webApp: string, licensesFile: string, system?: string): string[] {
  return [
    process.execPath,
    "build",
    "--compile",
    // The same as the first line of `index.ts`: nothing is read from the folder a command runs in.
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-tsconfig",
    "--no-compile-autoload-package-json",
    ...(system ? [`--target=bun-${system}`] : []),
    `--asset=${webApp}`,
    `--asset=${licensesFile}`,
    `--outfile=${file}`,
    "apps/cli/src/index.ts",
  ];
}

export function buildFile(folder: string, { webApp, licenses }: Contents, system?: string): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, COMMAND);
  const licensesFile = join(folder, LICENSES_FILE);
  writeFileSync(licensesFile, licenses);
  run(compileCommand(file, webApp, licensesFile, system));
  return file;
}

async function buildTarget(system: string, contents: Contents): Promise<string> {
  const folder = join(DIST, system);
  const tempDir = mkdtempSync(join(tmpdir(), `deepfactory-cli-${system}-`));
  try {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const file = join(folder, COMMAND);
    const licensesFile = join(folder, LICENSES_FILE);
    writeFileSync(licensesFile, contents.licenses);
    await runAsync(compileCommand(file, contents.webApp, licensesFile, system), {
      TMPDIR: tempDir,
      TEMP: tempDir,
      TMP: tempDir,
    });
    const name = `${COMMAND}-${system}.tar.gz`;
    const packed = join(DIST, name);
    await runAsync(["tar", "-czf", packed, "-C", folder, COMMAND, LICENSES_FILE]);
    const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(packed).bytes()).digest("hex");
    return `${digest}  ${name}\n`;
  } finally {
    rmSync(folder, { recursive: true, force: true });
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function buildAll(contents: Contents): Promise<void> {
  if (!isBunLicenseCurrent()) throw new Error(`Save the license of Bun ${Bun.version} in apps/cli/licenses/ first.`);
  mkdirSync(DIST, { recursive: true });
  const lines = await Promise.all(SYSTEMS.map((system) => buildTarget(system, contents)));
  const checksums = lines.join("");
  await Bun.write(join(DIST, "SHA256SUMS"), checksums);
  console.log(checksums.trimEnd());
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
  return value;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const webApp = join(ROOT, "apps/web/out");
  if (!existsSync(join(webApp, "index.html"))) throw new Error("Build the web app first: bun run build:web");

  const licensesOnlyPath = flagValue(args, "--licenses-only");
  if (licensesOnlyPath) {
    const licenses = await collectLicenses(webApp);
    mkdirSync(dirname(resolve(ROOT, licensesOnlyPath)), { recursive: true });
    writeFileSync(resolve(ROOT, licensesOnlyPath), licenses);
    process.exit(0);
  }

  const licensesPath = flagValue(args, "--licenses");
  const licenses = licensesPath ? await Bun.file(resolve(ROOT, licensesPath)).text() : await collectLicenses(webApp);
  const contents = { webApp, licenses };
  if (args.includes("--all")) await buildAll(contents);
  else console.log(buildFile(DIST, contents));
}
