import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import type { NetworkPolicy, ResolvedRunner } from "@deepagentsdk/factory-spec";
import type { SandboxHandle } from "@deepagentsdk/factory-protocol";
import { BunProcessExecutor, DockerSandboxProvider, EgressProxy } from "../src/index.ts";

/** Set it to an image that has `sh`, `curl`, `git` and Node.js to run these against a real Docker daemon. */
const DOCKER_IMAGE = process.env.DEEPFACTORY_TEST_DOCKER_IMAGE;

const MCP_PATH = "/api/v1/mcp/multi-agent";
/** Stands in for the server: it listens on every address, as the one in Docker does. */
let server: ReturnType<typeof Bun.serve>;
let gateway: ReturnType<typeof Bun.serve>;
let requests: string[] = [];
let hangUps: number[] = [];

beforeAll(() => {
  const answer = (name: string) => async (req: Request) => {
    const { pathname, search } = new URL(req.url);
    requests.push(`${name} ${req.method} ${pathname}${search}`);
    return new Response(`${name} got ${await req.text()} with ${req.headers.get("authorization")}`);
  };
  server = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: answer("server") });
  gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/size") return new Response(String((await req.arrayBuffer()).byteLength));
      if (pathname !== "/think") return answer("gateway")(req);
      req.signal.addEventListener("abort", () => hangUps.push(Date.now()));
      await Bun.sleep(15_000);
      return new Response("thought");
    },
  });
});
afterEach(() => {
  requests = [];
  hangUps = [];
});
afterAll(async () => {
  await Promise.all([server.stop(true), gateway.stop(true)]);
});

const serverUrls = () => [
  `http://127.0.0.1:${server.port}${MCP_PATH}`,
  `http://127.0.0.1:${gateway.port}/`,
];
const ownAddresses = () =>
  Object.values(networkInterfaces()).flatMap((all) => (all ?? []).filter((a) => a.family === "IPv4"));

describe.skipIf(!DOCKER_IMAGE)("a real Docker sandbox", () => {
  const runner: ResolvedRunner = {
    name: "default",
    os: "linux",
    linux: { dockerImage: DOCKER_IMAGE ?? "unused" },
    capabilities: { computerUse: false },
    setupCommands: [],
    runnerHash: "isolation",
  };

  async function withSandbox(
    networkPolicy: NetworkPolicy | null,
    run: (sh: (script: string) => Promise<string>, handle: SandboxHandle) => Promise<void>,
  ) {
    const provider = new DockerSandboxProvider({ controlPlaneContainer: "auto" });
    const handle = await provider.allocate({
      runId: `isolation-${crypto.randomUUID()}`,
      target: await provider.resolveRunner(runner),
      env: {},
      networkPolicy,
      // So that not even a trusted factory opens this machine.
      isServerFactory: true,
      serverUrls: serverUrls(),
    });
    try {
      await run(async (script) => {
        let out = "";
        for await (const chunk of provider.execStream(handle, { cmd: ["sh", "-c", script] })) {
          if (chunk.stream !== "exit") out += chunk.data;
        }
        return out;
      }, handle);
    } finally {
      await provider.release(handle);
    }
    const left = await new BunProcessExecutor().run([
      "docker", "ps", "-aq", "--filter", `label=specfoundry.run=${handle.runId}`,
    ]);
    expect(left.stdout).toBe("");
  }

  for (const [name, policy] of [
    ["no networkPolicy", null],
    ["an empty networkPolicy", {}],
    ["a networkPolicy that allows this machine", { allowedHosts: ["127.0.0.1", "localhost", "host.docker.internal"] }],
    ["a networkPolicy with only deniedHosts", { deniedHosts: ["example.com"] }],
  ] as Array<[string, NetworkPolicy | null]>) {
    test(`with ${name} can't reach this machine, except for what the run may call`, () =>
      withSandbox(policy, async (sh, handle) => {
        const hosts = ["127.0.0.1", "localhost", "[::1]", "host.docker.internal", "0.0.0.0", "deepfactory-proxy"];
        hosts.push(...ownAddresses().map((a) => a.address));
        const urls = hosts.flatMap((host) => [
          `http://${host}:${server.port}/api/v1/runs`,
          `http://${host}:${gateway.port}/`,
        ]);
        const ways = ["--noproxy '*'", '--noproxy "" -x "$HTTP_PROXY"', '--noproxy "" -p -x "$HTTP_PROXY"'];
        const attempts = urls.flatMap((url) => ways.map((way) => `curl -s -m 3 ${way} '${url}' &`));
        // The first address of each network the sandbox is on is where Docker puts the host.
        attempts.push(
          `for ip in $(node -p 'Object.values(os.networkInterfaces()).flat().filter((a) => a.family === "IPv4").map((a) => a.address).join(" ")'); do curl -s -m 3 --noproxy '*' http://\${ip%.*}.1:${server.port}/api/v1/runs; done`,
        );
        await sh(`${attempts.join("\n")}\nwait`);
        const [mcp = "", models = ""] = handle.serverUrls ?? [];
        await sh(`curl -s -m 3 '${mcp}/../../runs'; curl -s -m 3 --path-as-is '${mcp}/../../runs'; curl -s -m 3 '${mcp}/more'`);
        // The run may call all of the gateway, so the proxy lets those requests through.
        expect(requests.filter((request) => request !== "gateway GET /")).toEqual([]);

        requests = [];
        expect(await sh(`curl -sS -m 5 -H 'Authorization: Bearer run' -d hello '${mcp}?x=1'`)).toBe(
          "server got hello with Bearer run",
        );
        expect(await sh(`curl -sS -m 5 -d hello '${models}v1/messages'`)).toBe("gateway got hello with null");
        expect(requests).toEqual([
          `server POST ${MCP_PATH}?x=1`,
          "gateway POST /v1/messages",
        ]);
      }), 120_000);
  }

  test("can wait for, hang up on, and send a lot to what the run may call", () =>
    withSandbox({}, async (sh, handle) => {
      const models = handle.serverUrls![1]!;
      expect(await sh(`curl -s -I ${models}`)).toStartWith("HTTP/1.1 200");
      expect(await sh(`head -c 50000000 /dev/zero | curl -s --data-binary @- ${models}size`)).toBe("50000000");
      expect(await sh(`curl -s ${models}think`)).toBe("thought");
      expect(hangUps).toEqual([]);

      await sh(`curl -s -m 1 ${models}think`);
      const start = Date.now();
      while (hangUps.length === 0 && Date.now() - start < 3000) await Bun.sleep(20);
      expect(hangUps).toHaveLength(1);
    }), 60_000);

  test("reaches its own local servers without the proxy", () =>
    withSandbox(null, async (sh) => {
      const script =
        `node -e 'require("http").createServer((q, r) => r.end("mine")).listen(${server.port})' & ` +
        `sleep 1; curl -s -m 3 http://localhost:${server.port}/`;
      expect(await sh(script)).toBe("mine");
    }), 30_000);

  for (const [name, policy, other] of [
    ["any public host with no networkPolicy", null, "200"],
    ["only its allowedHosts", { allowedHosts: ["registry.npmjs.org", "github.com"] }, "000"],
  ] as Array<[string, NetworkPolicy | null, string]>) {
    test(`reaches ${name}`, () =>
      withSandbox(policy, async (sh) => {
        const getStatus = (url: string) => sh(`curl -s -m 20 -o /dev/null -w '%{http_code}' ${url}`);
        expect(await getStatus("https://registry.npmjs.org/")).toBe("200");
        expect(await sh("git ls-remote https://github.com/octocat/Hello-World HEAD")).toContain("HEAD");
        expect(await getStatus("https://nodejs.org/en")).toBe(other);
      }), 90_000);
  }
});
