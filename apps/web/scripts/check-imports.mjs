import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SRC_ROOT = resolve(import.meta.dirname, "../src");

const files = readdirSync(SRC_ROOT, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
  .map((entry) => relative(SRC_ROOT, join(entry.parentPath, entry.name)).replace(/\\/g, "/"))
  .sort();

const errors = [];
for (const file of files) {
  if (/(^|\/)index\.tsx?$/.test(file)) errors.push(`${file}: barrel files aren't allowed`);

  const source = readFileSync(join(SRC_ROOT, file), "utf8");
  const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  const [layer, feature] = file.split("/");

  for (const target of imports) {
    const [, targetLayer, targetFeature] = /^@\/([^/]+)\/([^/]+)/.exec(target) ?? [];
    if (["components", "lib", "types"].includes(layer) && ["features", "app"].includes(targetLayer)) {
      errors.push(`${file}: shared code can't import ${target}`);
    }
    if (layer === "features" && targetLayer === "app") {
      errors.push(`${file}: features can't import ${target}`);
    }
    if (layer === "features" && targetLayer === "features" && targetFeature !== feature) {
      errors.push(`${file}: features can't import another feature, ${target}`);
    }
  }
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`Import check passed (${files.length} files).`);
