/**
 * Builds the CLI as one file that needs neither Bun nor this repo, with the web app inside it.
 *
 *   bun run build:cli          for this machine, in dist/
 *   bun run build:cli --all    for every system below, packed, with their checksums
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

interface Contents {
  /** The built web app. Its folder has to be called `out`. */
  webApp: string;
  licenses: string;
}

export function buildFile(folder: string, { webApp, licenses }: Contents, system?: string): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, COMMAND);
  const licensesFile = join(folder, LICENSES_FILE);
  writeFileSync(licensesFile, licenses);
  run([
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
  ]);
  return file;
}

async function buildAll(contents: Contents): Promise<void> {
  if (!isBunLicenseCurrent()) throw new Error(`Save the license of Bun ${Bun.version} in apps/cli/licenses/ first.`);
  let checksums = "";
  for (const system of SYSTEMS) {
    const folder = join(DIST, system);
    buildFile(folder, contents, system);
    const name = `${COMMAND}-${system}.tar.gz`;
    const packed = join(DIST, name);
    run(["tar", "-czf", packed, "-C", folder, COMMAND, LICENSES_FILE]);
    rmSync(folder, { recursive: true });
    checksums += `${new Bun.CryptoHasher("sha256").update(await Bun.file(packed).bytes()).digest("hex")}  ${name}\n`;
  }
  await Bun.write(join(DIST, "SHA256SUMS"), checksums);
  console.log(checksums.trimEnd());
}

if (import.meta.main) {
  const webApp = join(ROOT, "apps/web/out");
  if (!existsSync(join(webApp, "index.html"))) throw new Error("Build the web app first: bun run build:web");
  const contents = { webApp, licenses: await collectLicenses(webApp) };
  if (process.argv.includes("--all")) await buildAll(contents);
  else console.log(buildFile(DIST, contents));
}
