/**
 * Builds the public website into `apps/site/out`: the home page, with the browser demo at `/demo`
 * and the docs at `/docs`. Run `build:web` and `build:demo` first. The result is only files.
 */
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { unpack } from "../../demo/recording";
import { site } from "./config";
import { runsOf } from "./runs";

const here = import.meta.dir;
const root = join(here, "../..");
const out = join(here, "out");
const web = join(root, "apps/web/out");
const demo = join(root, "apps/web/out-demo");

const FONTS = {
  "jersey-15": "@fontsource/jersey-15/files/jersey-15-latin-400-normal.woff2",
  "plex-mono-400": "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2",
  "plex-mono-600": "@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-600-normal.woff2",
};
/** What the docs need from the web app's build. The rest of it is the app. */
const DOCS = ["docs", "docs.html", "docs.txt", "_next", "api/search", "llms.txt", "llms-full.txt", "icon.svg"];

for (const [file, script] of [[join(web, "docs.html"), "build:web"], [join(demo, "chat.html"), "build:demo"]] as const) {
  if (!(await Bun.file(file).exists())) throw new Error(`${file} is missing. Run \`bun run ${script}\` first.`);
}
await rm(out, { recursive: true, force: true });
await cp(demo, join(out, "demo"), { recursive: true });
for (const path of DOCS) await cp(join(web, path), join(out, path), { recursive: true });

for (const [name, path] of Object.entries(FONTS)) {
  await Bun.write(join(out, "fonts", `${name}.woff2`), Bun.file(join(here, "node_modules", path)));
}
const PICTURES = ["favicon.svg", "og.png", "still.webp", "still-dark.webp", "still-phone.webp", "still-phone-dark.webp"];
for (const file of PICTURES) {
  await Bun.write(join(out, file), Bun.file(join(here, "src", file)));
}
await Bun.write(join(out, "LICENSE.txt"), Bun.file(join(root, "LICENSE")));
await Bun.write(join(out, "THIRD_PARTY_NOTICES.txt"), Bun.file(join(root, "THIRD_PARTY_NOTICES.md")));

const recording = unpack(await Bun.file(join(root, "demo/recording.json")).json());
const bundle = await Bun.build({
  entrypoints: [join(here, "src/page.ts")],
  outdir: out,
  target: "browser",
  splitting: true,
  minify: true,
  naming: { entry: "[name]-[hash].[ext]", chunk: "scene-[hash].[ext]" },
  define: { __RUNS__: JSON.stringify(runsOf(recording)), __NAME__: JSON.stringify(site.name) },
});

const entry = bundle.outputs.find(({ kind }) => kind === "entry-point")!.path.slice(out.length);

const style = (await Bun.file(join(here, "src/style.css")).text()).trim();
const policy = [
  "default-src 'self'",
  `style-src 'sha256-${new Bun.CryptoHasher("sha256").update(style).digest("base64")}'`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const values: Record<string, string> = {
  ...site,
  entry,
  policy,
  style,
  clone: site.repositoryUrl
    ? site.repositoryUrl.endsWith(".git")
      ? site.repositoryUrl
      : `${site.repositoryUrl}.git`
    : "<repository-url>",
};
const template = await Bun.file(join(here, "src/index.html")).text();
const html = template
  .replace(/<!--repository-->(.*?)<!--\/repository-->/gs, site.repositoryUrl ? "$1" : "")
  .replace(/{{(\w+)}}/g, (_, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`index.html asks for ${key}, which build.ts doesn't have.`);
    return key === "style" ? value : value.replaceAll("<", "&lt;");
  });
await Bun.write(join(out, "index.html"), html);

for (const { path } of bundle.outputs) {
  const size = Bun.gzipSync(await Bun.file(path).bytes()).length / 1024;
  console.log(`${path.slice(out.length + 1)}: ${size.toFixed(0)} KB compressed`);
}
if (!site.repositoryUrl) console.warn("No repositoryUrl in apps/site/config.ts, so the page has no link to the code yet.");
console.log("Built the website in apps/site/out. See it with `bun run serve:site`.");
