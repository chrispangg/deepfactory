import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const LICENSES_FILE = "LICENSES.txt";
const ROOT = resolve(import.meta.dir, "../../..");

/** The folder `serve` shows the web app from, if it has been built. */
export function findWebApp(): string | undefined {
  // The CLI built as one file has the folder inside it, under its own name.
  const folder = Bun.isStandaloneExecutable ? join(import.meta.dir, "out") : join(ROOT, "apps/web/out");
  return existsSync(folder) ? folder : undefined;
}

/** Built as one file, the CLI has the licenses of the packages inside it too. Otherwise they're in `node_modules`. */
export function readLicenses(): string {
  const files = Bun.isStandaloneExecutable
    ? [join(import.meta.dir, LICENSES_FILE)]
    : [join(ROOT, "LICENSE"), join(ROOT, "THIRD_PARTY_NOTICES.md")];
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}
