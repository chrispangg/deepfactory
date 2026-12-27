import { afterEach, describe, expect, mock, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { connect } from "node:net";
import { EgressProxy, type EgressProxyOptions } from "../src/index.ts";

const PRIVATE_NAME = "gitlab.corp.example";
const PRIVATE_ADDRESS = "10.99.98.97";
const lookups = await import("node:dns/promises");
mock.module("node:dns/promises", () => ({
  ...lookups,
  lookup: async (host: string, options: { all: true }) =>
    host === PRIVATE_NAME ? [{ address: PRIVATE_ADDRESS, family: 4 }] : lookups.lookup(host, options),
}));

const proxies: EgressProxy[] = [];
afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.stop()));
});

/** Ambient proxy settings, especially NO_PROXY, would bypass the explicit proxy under test. */
async function withoutProxyEnv<T>(run: () => Promise<T>): Promise<T> {
  const names = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const [name] of saved) delete process.env[name];
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function startProxy(allowedHosts: string[], options: EgressProxyOptions = {}): Promise<EgressProxy> {
  const proxy = new EgressProxy({ allowedHosts }, options);
  proxies.push(proxy);
  await proxy.start();
  return proxy;
}

/** Whether the proxy would connect to `host`, and what it says if it wouldn't. Nothing answers there. */
async function ask(proxy: EgressProxy, host: string, url = proxy.getUrl()): Promise<string> {
  const { username, password } = new URL(url);
  const auth = password ? `Proxy-Authorization: Basic ${btoa(`${username}:${password}`)}\r\n` : "";
  return new Promise((resolve) => {
    const socket = connect(proxy.port, "127.0.0.1", () => {
      socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n${auth}\r\n`);
    });
    let answer = "";
    const done = () => {
      clearInterval(timer);
      socket.destroy();
      const isTrying = proxy.auditLog.some((entry) => entry.host === host && entry.allowed);
      resolve(isTrying ? "allowed" : answer);
    };
    const timer = setInterval(() => {
      if (proxy.auditLog.some((entry) => entry.allowed)) done();
    }, 10);
    socket.on("data", (data) => (answer += data));
    socket.on("close", done);
  });
}

describe("private addresses", () => {
  for (const [name, host] of [
    ["an address", PRIVATE_ADDRESS],
    ["a name that leads to one", PRIVATE_NAME],
  ] as const) {
    test(`${name} opens to a repo's run only through the server's setting`, async () => {
      const refusal = await ask(await startProxy([host]), host);
      expect(refusal).toContain("403 Forbidden");
      expect(refusal).toContain("the server's owner has to add it to DEEPFACTORY_SANDBOX_PRIVATE_HOSTS");
      expect(await ask(await startProxy([host], { privateHosts: [host] }), host)).toBe("allowed");
    });

    test(`${name} opens to the server's own factory through its allowedHosts`, async () => {
      expect(await ask(await startProxy([host], { trustsAllowedHosts: true }), host)).toBe("allowed");
    });
  }

  test("the setting doesn't open a host that the run's own list leaves out", async () => {
    const proxy = await startProxy([], { privateHosts: [PRIVATE_NAME] });
    expect(await ask(proxy, PRIVATE_NAME)).toContain("403 Forbidden");
  });
});

describe("a run's proxy password", () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => Response.json({ auth: req.headers.get("proxy-authorization"), path: new URL(req.url).pathname }),
  });
  const serverUrls = [`http://127.0.0.1:${upstream.port}/mcp`];

  test("keeps other runs out of it", () =>
    withoutProxyEnv(async () => {
      const strict = await startProxy(["nothing.example"], { serverUrls });
      const loose = await startProxy([PRIVATE_NAME], { serverUrls, trustsAllowedHosts: true });
      for (const url of [`http://127.0.0.1:${loose.port}`, strict.getUrl()]) {
        expect(await ask(loose, PRIVATE_NAME, url)).toContain("407 Proxy Authentication Required");
        const proxy = url.replace(String(strict.port), String(loose.port));
        expect((await fetch(serverUrls[0]!, { proxy })).status).toBe(407);
      }

      const [others] = strict.getServerUrls(`http://127.0.0.1:${loose.port}`);
      expect((await fetch(others!)).status).toBe(403);
      const [own] = loose.getServerUrls(`http://127.0.0.1:${loose.port}`);
      expect(await (await fetch(own!)).json()).toEqual({ auth: null, path: "/mcp" });
    }));

  test("isn't passed on", () =>
    withoutProxyEnv(async () => {
      const proxy = await startProxy([], { serverUrls });
      const res = await fetch(serverUrls[0]!, { proxy: proxy.getUrl() });
      expect(await res.json()).toEqual({ auth: null, path: "/mcp" });
    }));
});

test("this machine stays closed to every run", async () => {
  const own = Object.values(networkInterfaces()).flatMap((all) => all ?? []).find((a) => a.family === "IPv4")!.address;
  const proxy = await startProxy([own], { privateHosts: [own], trustsAllowedHosts: true });
  expect(await ask(proxy, own)).toContain("403 Forbidden");
});
