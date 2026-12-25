/** Answers a request for one of the bare repositories in `root`, over Git's HTTP protocol. */
export async function serveGit(root: string, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const proc = Bun.spawn(["git", "http-backend"], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: "test",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers.get("content-type") ?? "",
      HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
      GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
    },
    stdin: new Uint8Array(await req.arrayBuffer()),
    stderr: "ignore",
  });
  const output = Buffer.from(await new Response(proc.stdout).arrayBuffer());
  const split = output.indexOf("\r\n\r\n");
  const headers = new Headers();
  let status = 200;
  for (const line of output.subarray(0, split).toString().split("\r\n")) {
    const [name = "", value = ""] = line.split(/:\s*(.*)/);
    if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
    else headers.append(name, value);
  }
  return new Response(output.subarray(split + 4), { status, headers });
}
