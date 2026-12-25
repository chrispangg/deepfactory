/** Checks the import rules in AGENTS.md: shared code, then features, then app. */
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";

const SRC_ROOT = resolve(process.argv[2] ?? join(import.meta.dirname, "../src"));
const IMPORT = /\b(?:from|import|require)\s*\(?\s*["'`]([^"'`]+)["'`]/g;

const files = readdirSync(SRC_ROOT, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => relative(SRC_ROOT, join(entry.parentPath, entry.name)).replace(/\\/g, "/"))
  .sort();

/** The imported path from `src/`, or undefined for a package. */
function toSourcePath(file, target) {
  if (target.startsWith("@/")) return target.slice(2);
  if (target.startsWith(".")) return posix.join(posix.dirname(file), target);
}

const errors = [];
for (const file of files) {
  if (/(^|\/)index\.tsx?$/.test(file)) errors.push(`${file}: barrel files aren't allowed`);

  const [layer, feature] = file.split("/");
  if (layer === "app") continue;

  for (const [, target] of readFileSync(join(SRC_ROOT, file), "utf8").matchAll(IMPORT)) {
    const [targetLayer, targetFeature] = toSourcePath(file, target)?.split("/") ?? [];
    if (layer !== "features") {
      if (["features", "app"].includes(targetLayer)) {
        errors.push(`${file}: shared code can't import ${target}`);
      }
    } else if (targetLayer === "app") {
      errors.push(`${file}: features can't import ${target}`);
    } else if (targetLayer === "features" && targetFeature !== feature) {
      errors.push(`${file}: features can't import another feature, ${target}`);
    }
  }
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`Import check passed (${files.length} files).`);
