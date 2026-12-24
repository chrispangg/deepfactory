/** Serves the built demo as a static host would, with no API behind it. */
import { join } from "node:path";

const out = join(import.meta.dir, "../apps/web/out-demo");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 4320),
  async fetch(req) {
    const { pathname, origin } = new URL(req.url);
    if (pathname === "/") return Response.redirect(`${origin}/demo`);
    if (pathname !== "/demo" && !pathname.startsWith("/demo/")) return new Response("Not found", { status: 404 });
    const path = decodeURIComponent(pathname).slice("/demo".length).replace(/\/$/, "");
    for (const name of [path || "/index.html", `${path}.html`]) {
      const file = Bun.file(join(out, name));
      if (await file.exists()) return new Response(file);
    }
    return new Response("Not found", { status: 404 });
  },
});
console.log(`Demo: ${server.url}demo`);
