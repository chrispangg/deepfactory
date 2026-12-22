import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { printErrors, scanURLs, validateFiles } from "next-validate-link";

const WEB_ROOT = resolve(import.meta.dirname, "..");
const CONTENT_ROOT = join(WEB_ROOT, "content", "docs");

function isRouteGroup(segment) {
  return segment.startsWith("(") && segment.endsWith(")");
}

function filePathToSlugs(filePath) {
  const rel = relative(CONTENT_ROOT, filePath).replace(/\\/g, "/");
  const withoutExt = rel.replace(/\.(mdx|md)$/i, "");
  const parts = withoutExt.split("/").filter((part) => part.length > 0 && !isRouteGroup(part));
  if (parts[parts.length - 1] === "index") {
    parts.pop();
  }
  return parts;
}

function extractHeadings(markdown) {
  const headings = [];
  const counts = new Map();
  let inFence = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```") || line.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (!match) continue;
    const rawText = match[1].replace(/\s+#*$/, "").trim();
    const explicitId = /\[#([^\]]+)\]\s*$/.exec(rawText);
    const baseSlug = explicitId
      ? explicitId[1]
      : rawText
          .toLowerCase()
          .replace(/`([^`]+)`/g, "$1")
          .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
          .replace(/[^a-z0-9\s-]/g, "")
          .trim()
          .replace(/\s+/g, "-");
    if (!baseSlug) continue;
    const seen = counts.get(baseSlug) ?? 0;
    counts.set(baseSlug, seen + 1);
    headings.push(seen === 0 ? baseSlug : `${baseSlug}-${seen}`);
  }
  return headings;
}

function walkDocs(dir, acc = { mdxFiles: [], metaFiles: [] }) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkDocs(full, acc);
    } else if (entry === "meta.json") {
      acc.metaFiles.push(full);
    } else if (entry.endsWith(".mdx") || entry.endsWith(".md")) {
      acc.mdxFiles.push(full);
    }
  }
  return acc;
}

function validateMetaFiles(metaFiles) {
  const errors = [];
  let rootTabs = 0;

  for (const metaPath of metaFiles) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(metaPath, "utf8"));
    } catch (err) {
      errors.push(`${relative(WEB_ROOT, metaPath)}: invalid JSON (${err.message})`);
      continue;
    }

    if (parsed.root === true) {
      rootTabs += 1;
      if (!parsed.title || typeof parsed.title !== "string") {
        errors.push(`${relative(WEB_ROOT, metaPath)}: root meta.json must specify a string "title"`);
      }
    }

    const folder = dirname(metaPath);
    if (!Array.isArray(parsed.pages)) continue;

    const declared = new Set();
    let hasSpread = false;

    for (const rawEntry of parsed.pages) {
      if (typeof rawEntry !== "string") {
        errors.push(`${relative(WEB_ROOT, metaPath)}: non-string entry in pages`);
        continue;
      }
      const entry = rawEntry.trim();
      if (
        entry === "..." ||
        entry.startsWith("...") ||
        entry.startsWith("---") ||
        entry.startsWith("[") ||
        entry.startsWith("!")
      ) {
        if (entry === "..." || entry.startsWith("...")) hasSpread = true;
        continue;
      }

      const targetDir = join(folder, entry);
      const targetMdx = join(folder, `${entry}.mdx`);
      const targetMd = join(folder, `${entry}.md`);

      if (
        (existsSync(targetDir) && statSync(targetDir).isDirectory()) ||
        existsSync(targetMdx) ||
        existsSync(targetMd)
      ) {
        declared.add(entry);
      } else {
        errors.push(
          `${relative(WEB_ROOT, metaPath)}: page entry "${entry}" does not match any file or folder`,
        );
      }
    }

    if (!hasSpread) {
      for (const item of readdirSync(folder)) {
        if (item === "meta.json") continue;
        const full = join(folder, item);
        const stat = statSync(full);
        const key = stat.isDirectory() ? item : item.replace(/\.(mdx|md)$/i, "");
        if (!stat.isDirectory() && extname(item) !== ".mdx" && extname(item) !== ".md") {
          continue;
        }
        if (!declared.has(key)) {
          errors.push(
            `${relative(WEB_ROOT, full)}: orphan doc entry not listed in ${relative(WEB_ROOT, metaPath)}`,
          );
        }
      }
    }
  }

  if (rootTabs === 0) {
    errors.push("content/docs: expected at least one root meta.json tab (\"root\": true)");
  }

  return errors;
}

async function main() {
  if (!existsSync(CONTENT_ROOT)) {
    console.error(`Docs content directory missing: ${CONTENT_ROOT}`);
    process.exit(1);
  }

  const { mdxFiles, metaFiles } = walkDocs(CONTENT_ROOT);
  const metaErrors = validateMetaFiles(metaFiles);
  if (metaErrors.length > 0) {
    console.error("Fumadocs meta.json validation failed:");
    for (const err of metaErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const docEntries = mdxFiles.map((file) => {
    const content = readFileSync(file, "utf8");
    const slugs = filePathToSlugs(file);
    const url = slugs.length === 0 ? "/docs" : `/docs/${slugs.join("/")}`;
    return {
      file,
      content,
      slugs,
      url,
      hashes: extractHeadings(content),
    };
  });

  const scanned = await scanURLs({
    preset: "next",
    cwd: WEB_ROOT,
    populate: {
      "docs/[[...slug]]": docEntries.map((entry) => ({
        value: { slug: entry.slugs },
        hashes: entry.hashes,
      })),
    },
  });

  const results = await validateFiles(
    docEntries.map((entry) => ({
      path: relative(WEB_ROOT, entry.file),
      content: entry.content,
      url: entry.url,
    })),
    {
      scanned,
      markdown: {
        components: {
          Card: { attributes: ["href"] },
        },
      },
      checkRelativePaths: "as-url",
    },
  );

  printErrors(results, true);
  console.log(
    `docs:check passed (${docEntries.length} MDX pages, ${metaFiles.length} meta.json files validated).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
