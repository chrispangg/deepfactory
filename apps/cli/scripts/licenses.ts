import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const WEB = join(ROOT, "apps/web");

/** These come without a license file. Each has the same license as the package next to it, or as this project. */
const SAME_LICENSE: Record<string, string> = {
  "@edge-runtime/cookies": "next",
  "drizzle-orm": "this project",
  "fumadocs-ui": "fumadocs-core",
};
/** CC0, which asks for nothing. */
const PUBLIC_DOMAIN = ["string-hash"];
/** Only the browser gets these, so the build's source maps, which are of the server's code, don't have them. */
const NEXT_IN_BROWSER = ["scheduler", "process"];
/** Names in some packages' own source maps, for files that npm doesn't have. */
const NOT_PACKAGES = ["shared", "src"];

interface SourceMap {
  sources?: string[];
  sections?: Array<{ map: SourceMap }>;
}

const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n").trim();
const listSources = ({ sources = [], sections = [] }: SourceMap): string[] => [
  ...sources,
  ...sections.flatMap(({ map }) => listSources(map)),
];

/** The folder of the package that a file is from. Next.js has copies of other packages inside it. */
function findPackage(file: string): string | undefined {
  return /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?:\/dist\/compiled\/(?:@[^/]+\/)?[^/]+)?(?=\/)/.exec(file)?.[0];
}

/** The packages whose code is in the command. */
async function listCliPackages(): Promise<string[]> {
  const { metafile } = await Bun.build({
    entrypoints: [join(ROOT, "apps/cli/src/index.ts")],
    root: ROOT,
    target: "bun",
    metafile: true,
  });
  return Object.keys(metafile!.inputs).flatMap((file) => findPackage(resolve(file)) ?? []);
}

/** The packages whose code or styles are in the web app that was built last. */
function listWebPackages(webApp: string): string[] {
  const build = join(WEB, ".next");
  const id = existsSync(join(build, "BUILD_ID")) && read(join(build, "BUILD_ID"));
  if (!id || !existsSync(join(webApp, "_next/static", id))) {
    throw new Error("Something else was built after the web app. Build it again: bun run build:web");
  }
  const files = [...new Bun.Glob("server/**/*.map").scanSync({ cwd: build, absolute: true })].flatMap((map) =>
    listSources(JSON.parse(read(map)) as SourceMap).map((source) => {
      // Turbopack puts how it changed a file after its path.
      const path = decodeURIComponent(source).split(" {")[0]!;
      return path.startsWith("turbopack:///[project]/")
        ? join(ROOT, path.slice("turbopack:///[project]/".length))
        : resolve(dirname(map), path);
    }),
  );
  const { resolve: find } = createRequire(join(WEB, "package.json"));
  const next = dirname(find("next/package.json"));
  const styles = [...read(join(WEB, "src/app/globals.css")).matchAll(/^@import "([^."][^"]*)"/gm)].map(([, name]) =>
    // This one only has styles, so there's no main file to find.
    findPackage(name === "tw-animate-css" ? join(WEB, "node_modules", name, "index.css") : find(name!))!,
  );
  return [
    ...files.flatMap((file) => findPackage(file) ?? []).filter((path) => ![...PUBLIC_DOMAIN, ...NOT_PACKAGES].includes(basename(path))),
    ...NEXT_IN_BROWSER.map((name) => join(next, "dist/compiled", name)),
    ...styles,
  ];
}

const findLicenseFiles = (folder: string) =>
  readdirSync(folder)
    .filter((file) => /^(licen[cs]e|copying|notice)(\.|-|$)/i.test(file))
    .sort()
    .map((file) => join(folder, file));

function readLicense(folder: string, all: string[]): { name: string; text: string } {
  const { name, version } = JSON.parse(read(join(folder, "package.json"))) as { name: string; version?: string };
  const same = SAME_LICENSE[name];
  const from = same === "this project" ? ROOT : same ? all.find((other) => other.endsWith(`/node_modules/${same}`)) : folder;
  const files = from ? findLicenseFiles(from) : [];
  if (files.length === 0) throw new Error(`${name} has no license file. Find its license, and add it to licenses.ts.`);
  return { name: version ? `${name} ${version}` : name.replace(/-builtin$/, ""), text: files.map(read).join("\n\n") };
}

/** The license of everything that's in the command built as one file: this project, npm packages, and Bun. */
export async function collectLicenses(webApp: string): Promise<string> {
  const packages = [...new Set([...(await listCliPackages()), ...listWebPackages(webApp)])];
  const namesByText = new Map<string, Set<string>>();
  for (const path of packages) {
    const { name, text } = readLicense(path, packages);
    namesByText.set(text, (namesByText.get(text) ?? new Set()).add(name));
  }
  const sections = [...namesByText]
    .map(([text, names]) => `## ${[...names].sort().join(", ")}\n\n${text}`)
    .sort((a, b) => a.localeCompare(b, "en"));
  return [
    read(join(ROOT, "LICENSE")),
    read(join(ROOT, "THIRD_PARTY_NOTICES.md")),
    "# Packages From npm",
    ...sections,
    "# Bun",
    read(getBunLicense()),
    "",
  ].join("\n\n");
}

const getBunLicense = () => join(ROOT, "apps/cli/licenses", readdirSync(join(ROOT, "apps/cli/licenses"))[0]!);

/** Whether the saved copy of Bun's license is of the Bun that's put inside the file. */
export const isBunLicenseCurrent = () => getBunLicense().endsWith(`/bun-${Bun.version}.md`);
