/**
 * Fails when a branch changes code but no docs page, unless one of its commit messages has a line
 * `No docs needed: <reason>`. Takes the commit to compare with, `origin/main` by default.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const base = process.argv[2] ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "origin/main");
const DOCS = "apps/web/content/docs/";
const TEST = /(^|\/)(test|e2e)\/|\.test\.tsx?$/;

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 28 });
const lines = (text) => text.split("\0").filter(Boolean);

process.chdir(git("rev-parse", "--show-toplevel").trim());

/** The table in AGENTS.md that says which docs pages describe which code. */
const surfaces = readFileSync("AGENTS.md", "utf8")
  .split("\n")
  .filter((line) => line.startsWith("| `"))
  .map((row) => {
    const [, code, pages] = row.split("|");
    const paths = [...code.replace(/\(.*?\)/g, "").matchAll(/`([^`]+)`/g)].map(([, path]) => path);
    return { matches: paths.map(toPattern), pages: pages.trim() };
  });
if (surfaces.length === 0) throw new Error("AGENTS.md has no table of code and docs pages.");

function toPattern(path) {
  const escaped = path.replace(/\/$/, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", "[^/]*")}(/|$)`);
}

const changed = [
  ...lines(git("diff", "--name-only", "--no-renames", "-z", "--merge-base", base)),
  ...lines(git("ls-files", "--others", "--exclude-standard", "-z")),
];
const code = changed.flatMap((file) => {
  if (TEST.test(file) || file.startsWith(DOCS)) return [];
  const { pages } = surfaces.find(({ matches }) => matches.some((m) => m.test(file))) ?? {};
  return pages || /^(apps|packages)\/[^/]+\/src\//.test(file) ? [{ file, pages }] : [];
});
const reason = /^No docs needed:[ \t]*(\S.*)$/im.exec(git("log", "--format=%B", `${base}..HEAD`))?.[1];

if (code.length === 0) {
  console.log("Docs change check passed (no code that needs docs changed).");
} else if (changed.some((file) => file.startsWith(DOCS))) {
  console.log("Docs change check passed (code and docs both changed).");
} else if (reason) {
  console.log(`Docs change check passed (no docs needed: ${reason})`);
} else {
  console.error(`This branch changes code, but nothing in ${DOCS}:\n`);
  for (const { file, pages } of code) {
    console.error(`  ${file}${pages ? `\n    described in ${pages}` : ""}`);
  }
  console.error(
    `\nUpdate the docs. If users and developers won't notice the change, say why in a commit instead:\n\n` +
      `  git commit --allow-empty -m "No docs needed: <reason>"\n`,
  );
  process.exit(1);
}
