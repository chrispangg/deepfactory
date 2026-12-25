/** Serves the built website as a static host would. */
import { join, normalize } from "node:path";

const out = join(import.meta.dir, "out");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 4330),
  async fetch(req) {
    const path = normalize(decodeURIComponent(new URL(req.url).pathname)).replace(/\/$/, "");
    for (const name of [path || "/index.html", `${path}.html`, `${path}/index.html`]) {
      const file = Bun.file(join(out, name));
      if (await file.exists()) return new Response(file);
    }
    return new Response("Not found", { status: 404 });
  },
});
console.log(`Website: ${server.url}`);
