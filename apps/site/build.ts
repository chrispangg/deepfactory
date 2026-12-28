/**
 * Builds the public website into `apps/site/out`: the home page, with the browser demo at `/demo`
 * and the docs at `/docs`. Run `build:web` and `build:demo` first. The result is only files.
 */
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { unpack } from "../../demo/recording";
import { site } from "./config";
import { renderHomeHtml } from "./render";
import { readPosts } from "./posts";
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
const blog = join(root, "apps/web/content/blog");
/** What the docs need from the web app's build. The rest of it is the app. */
const DOCS = [
  "docs",
  "docs.html",
  "docs.txt",
  "_next",
  "api/search",
  "llms.txt",
  "llms-full.txt",
  "icon.svg",
  "blog",
  "blog.html",
  "blog.txt",
  // The route tree payload the Next router asks for at the site root when /blog prefetches a link.
  "__next._tree.txt",
];

for (const [file, script] of [[join(web, "docs.html"), "build:web"], [join(demo, "chat.html"), "build:demo"]] as const) {
  if (!(await Bun.file(file).exists())) throw new Error(`${file} is missing. Run \`bun run ${script}\` first.`);
}
/** The newest posts, for the home page's Writing section. Empty means that section is left out. */
const posts = await readPosts(blog);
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
const template = await Bun.file(join(here, "src/index.html")).text();
const html = renderHomeHtml(template, site, { entry, policy, style }, posts.slice(0, 3));
await Bun.write(join(out, "index.html"), html);

for (const { path } of bundle.outputs) {
  const size = Bun.gzipSync(await Bun.file(path).bytes()).length / 1024;
  console.log(`${path.slice(out.length + 1)}: ${size.toFixed(0)} KB compressed`);
}
if (!site.repositoryUrl) console.warn("No repositoryUrl in apps/site/config.ts, so the page has no link to the code yet.");
console.log("Built the website in apps/site/out. See it with `bun run serve:site`.");
