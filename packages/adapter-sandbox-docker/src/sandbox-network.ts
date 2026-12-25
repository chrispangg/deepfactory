import { lookup } from "node:dns/promises";
import type { ProcessExecutor } from "./docker-provider.ts";

const FORWARDER_NAME = "deepfactory-proxy";
const FORWARDER_PORT = 8080;
/** The proxy's address inside a sandbox. */
export const SANDBOX_PROXY_URL = `http://${FORWARDER_NAME}:${FORWARDER_PORT}`;
/** What a sandbox reaches without the proxy: itself, so agents can call servers they start. */
export const SANDBOX_NO_PROXY = `localhost,127.0.0.1,::1,${FORWARDER_NAME}`;

/** Docker 20.10. Earlier ones ignore the option that leaves the host off a network. */
const MIN_DOCKER_API = [1, 41] as const;

const FORWARD_SCRIPT = `
const net = require("node:net");
const { TARGET_HOST: host, TARGET_PORT: port } = process.env;
net.createServer((client) => {
  const server = net.connect({ host, port: Number(port) });
  client.on("error", () => {});
  server.on("error", () => client.destroy());
  // An agent that hangs up has to end what it asked for, such as a paid model request.
  client.on("close", () => server.destroy());
  client.pipe(server).pipe(client);
}).listen(${FORWARDER_PORT});
`;

/** Ends once the proxy answers through the forwarder. */
const CHECK_SCRIPT = `
const end = Date.now() + 10000;
const check = () => fetch("http://127.0.0.1:${FORWARDER_PORT}/", { signal: AbortSignal.timeout(2000) }).then(
  () => process.exit(0),
  () => (Date.now() > end ? process.exit(1) : setTimeout(check, 100)),
);
check();
`;

/** How a sandbox's forwarder gets to the proxies on this server. */
export interface ServerRoute {
  /** Where the proxies listen, so that no more of the network than needed can use them. */
  listenHost: string;
  /** Docker networks to start the forwarder on, with this server's address on each. */
  targets: Array<{ network: string; host: string }>;
  image: string;
  /** Runs the scripts above. Both Node and Bun can. */
  runtime: string;
}

export interface SandboxNetwork {
  name: string;
  forwarderId: string;
}

interface DockerCli {
  docker: string;
  executor: ProcessExecutor;
}

async function runDocker({ docker, executor }: DockerCli, args: string[], failure: string): Promise<string> {
  const res = await executor.run([docker, ...args]);
  if (res.exitCode !== 0) throw new Error(`${failure}: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

/** Node's list of this machine's addresses leaves out Docker's while no container uses it. */
function canListenOn(hostname: string): boolean {
  try {
    Bun.listen({ hostname, port: 0, socket: { data() {} } }).stop();
    return true;
  } catch {
    return false;
  }
}

interface ContainerInfo {
  Image?: string;
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
}

/** Finds the way for a server in the given container, or for one that runs on the Docker host itself. */
export async function findServerRoute(
  cli: DockerCli,
  options: { container?: string | null; proxyHost: string; findDefaultImage: () => Promise<string> },
): Promise<ServerRoute> {
  const api = await cli.executor.run([cli.docker, "version", "--format", "{{.Server.APIVersion}}"]);
  const [major = 0, minor = 0] = api.stdout.trim().split(".").map(Number);
  if (major > 0 && (major < MIN_DOCKER_API[0] || (major === MIN_DOCKER_API[0] && minor < MIN_DOCKER_API[1]))) {
    throw new Error(
      "This Docker version can't keep sandboxes away from the server. Upgrade Docker Engine to 20.10 or later.",
    );
  }

  const useDefaultImage = async () => ({ image: await options.findDefaultImage(), runtime: "node" });
  let runtime: Pick<ServerRoute, "image" | "runtime"> | undefined;
  if (options.container) {
    const failure = `Couldn't look up this server's container '${options.container}'`;
    const inspected = await runDocker(cli, ["container", "inspect", options.container], failure);
    const [info] = JSON.parse(inspected) as ContainerInfo[];
    // The server's own image is always there, and has the Bun, or the CLI built as one file, that's running this.
    if (info?.Image) runtime = { image: info.Image, runtime: process.execPath };
    const targets = Object.entries(info?.NetworkSettings?.Networks ?? {}).flatMap(([network, { IPAddress }]) =>
      IPAddress ? [{ network, host: IPAddress }] : [],
    );
    if (targets.length > 0) return { ...(runtime ?? (await useDefaultImage())), listenHost: "0.0.0.0", targets };
  }

  runtime ??= await useDefaultImage();
  if (options.proxyHost !== "host.docker.internal") {
    // Containers on another Docker may not know a name that this server does, such as a Compose service's.
    const { address } = await lookup(options.proxyHost).catch(() => ({ address: options.proxyHost }));
    return { ...runtime, listenHost: "0.0.0.0", targets: [{ network: "bridge", host: address }] };
  }
  const gateways = await cli.executor.run([
    cli.docker, "network", "inspect", "bridge", "--format", "{{range .IPAM.Config}}{{.Gateway}} {{end}}",
  ]);
  const [gateway] = gateways.stdout.split(/\s+/).filter(Boolean);
  // Docker Desktop runs containers in a virtual machine, and passes this name on to our loopback.
  return gateway && canListenOn(gateway)
    ? { ...runtime, listenHost: gateway, targets: [{ network: "bridge", host: gateway }] }
    : { ...runtime, listenHost: "127.0.0.1", targets: [{ network: "bridge", host: options.proxyHost }] };
}

/**
 * Creates a network that leads nowhere: not to the internet, the Docker host or this server. The
 * only other container on it is a forwarder, which passes connections on to one proxy.
 */
export async function createSandboxNetwork(
  cli: DockerCli,
  options: { name: string; labels: string[]; route: ServerRoute; proxyPort: number },
): Promise<SandboxNetwork> {
  const { name, labels, route, proxyPort } = options;
  await runDocker(
    cli,
    [
      "network",
      "create",
      "--internal",
      // Otherwise the host has an address on the network, and with it every port it listens on.
      "--opt",
      "com.docker.network.bridge.inhibit_ipv4=true",
      ...labels,
      name,
    ],
    "Failed to create the sandbox's Docker network",
  );

  let forwarderId: string | undefined;
  try {
    let failure: unknown;
    for (const { network, host } of route.targets) {
      try {
        forwarderId = await runDocker(
          cli,
          [
            "run",
            "-d",
            "--init",
            ...labels,
            "--network",
            network,
            ...(host === "host.docker.internal" ? ["--add-host", `${host}:host-gateway`] : []),
            "--user",
            "65534:65534",
            "--read-only",
            "--tmpfs",
            "/tmp",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--pids-limit",
            "64",
            "--memory",
            "256m",
            // A sandbox must not be able to send packets on to the network behind this container.
            "--sysctl",
            "net.ipv4.ip_forward=0",
            "--no-healthcheck",
            "-e",
            `TARGET_HOST=${host}`,
            "-e",
            `TARGET_PORT=${proxyPort}`,
            // Without it, the CLI built as one file runs as itself, not as the Bun inside it.
            "-e",
            "BUN_BE_BUN=1",
            "--entrypoint",
            route.runtime,
            route.image,
            "-e",
            FORWARD_SCRIPT,
          ],
          "Failed to start the sandbox's network forwarder",
        );
        break;
      } catch (err) {
        failure = err;
      }
    }
    if (!forwarderId) throw failure;

    await runDocker(
      cli,
      ["exec", forwarderId, route.runtime, "-e", CHECK_SCRIPT],
      "The sandbox's network can't reach this server. If this machine has a firewall, let Docker's containers connect to it",
    );
    await runDocker(
      cli,
      ["network", "connect", "--alias", FORWARDER_NAME, name, forwarderId],
      "Failed to attach the network forwarder",
    );
    return { name, forwarderId };
  } catch (err) {
    await removeSandboxNetwork(cli, { name, forwarderId });
    throw err;
  }
}

export async function removeSandboxNetwork(
  { docker, executor }: DockerCli,
  { name, forwarderId }: { name: string; forwarderId?: string },
): Promise<void> {
  if (forwarderId) await executor.run([docker, "rm", "-f", forwarderId]);
  await executor.run([docker, "network", "rm", name]);
}
