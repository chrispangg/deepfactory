/**
 * Builds the public demo into `apps/web/out-demo`: the web app under `/demo`, with `stand-in.ts` in
 * place of a server. The result is only files, so any static host can serve it.
 */
import { join } from "node:path";
import { unpack } from "./recording";

const root = join(import.meta.dir, "..");
const out = join(root, "apps/web/out-demo");
const recordingFile = Bun.file(join(import.meta.dir, "recording.json"));
const { agent, tapes } = unpack(await recordingFile.json());

/** The browser enforces this wherever the demo is hosted: nothing is sent to or loaded from another site. */
const POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");
const HEAD = [
  `<meta http-equiv="Content-Security-Policy" content="${POLICY}">`,
  '<meta name="robots" content="noindex">',
  '<script src="/demo/stand-in.js"></script>',
].join("");

const build = Bun.spawnSync(["bun", "run", "build:web"], {
  cwd: root,
  env: {
    ...process.env,
    NEXT_OUTPUT: "export",
    NEXT_PUBLIC_DEMO_REQUEST: tapes.added.prompt,
    NEXT_PUBLIC_DEMO_AGENT: agent,
  },
  stdout: "inherit",
  stderr: "inherit",
});
if (!build.success) process.exit(1);

const bundle = await Bun.build({
  entrypoints: [join(import.meta.dir, "stand-in.ts")],
  target: "browser",
  format: "iife",
  minify: true,
});
await Bun.write(join(out, "stand-in.js"), bundle.outputs[0]!);
await Bun.write(join(out, "recording.json"), recordingFile);

for await (const page of new Bun.Glob("**/*.html").scan(out)) {
  const file = Bun.file(join(out, page));
  const html = await file.text();
  if (!html.includes("<head>")) throw new Error(`${page} has no <head> to load the demo from.`);
  await Bun.write(file, html.replace("<head>", () => `<head>${HEAD}`));
}
console.log("Built the demo in apps/web/out-demo. See it with `bun run serve:demo`.");
