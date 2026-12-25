import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP, type Socket } from "node:net";
import type { NetworkPolicy } from "@deepagentsdk/factory-spec";
import { resolveAllowedAddresses } from "./private-addresses.ts";

export interface EgressAuditEntry {
  host: string;
  port: number;
  method: string;
  allowed: boolean;
  ts: string;
}

export function normalizeHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 0 ? trimmed.slice(1, end) : trimmed;
  }
  if (isIP(trimmed) === 6) return trimmed;
  const colonIdx = trimmed.lastIndexOf(":");
  // "github.com." is the same host as "github.com".
  return (colonIdx > -1 ? trimmed.slice(0, colonIdx) : trimmed).replace(/\.$/, "");
}

/**
 * Evaluates SPEC.md §5.1 outbound networkPolicy:
 * - null / undefined: allow all egress
 * - empty object {} (no allowedHosts): deny all non-platform egress
 * - deniedHosts always overrides allowedHosts
 */
export function isHostAllowed(host: string, policy?: NetworkPolicy | null): boolean {
  if (!policy) return true;

  const target = normalizeHost(host);
  const denied = new Set((policy.deniedHosts ?? []).map(normalizeHost));
  if (denied.has(target)) return false;

  const allowed = policy.allowedHosts;
  if (allowed === undefined) {
    // Empty object {} or deniedHosts-only:
    // Per SPEC.md §5.1: "An empty object denies all non-platform egress."
    // If deniedHosts is present without allowedHosts, permit non-denied hosts;
    // if neither allowedHosts nor deniedHosts is present ({}), deny all.
    return (policy.deniedHosts?.length ?? 0) > 0;
  }

  const allowedSet = new Set(allowed.map(normalizeHost));
  return allowedSet.has(target);
}

/** Paths under this one and the password lead to `serverUrls`, by position: `.../0/...` is the first. */
const SERVER_PATH = "/server/";
const USER = "run";
const CHALLENGE = 'Basic realm="DeepFactory"';
const NEEDS_PASSWORD = "This proxy belongs to one run. Use the address in that run's HTTP_PROXY.\n";

export interface EgressProxyOptions {
  listenHost?: string;
  /** What the sandbox may call on the server. See `SandboxAllocateRequest.serverUrls`. */
  serverUrls?: string[];
  /** Hosts that may be on a private network. The policy must allow them too. */
  privateHosts?: string[];
  /** Whether the policy's author is trusted to open private addresses through `allowedHosts`. */
  trustsAllowedHosts?: boolean;
}

function isSame(given: string, expected: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

export class EgressProxy {
  private server: Server | null = null;
  private boundPort = 0;
  private readonly host: string;
  private readonly serverUrls: URL[];
  private readonly privateHosts: Set<string>;
  private readonly trustsAllowedHosts: boolean;
  /** Keeps other runs out, because each proxy follows the rules of one run. */
  private readonly password = randomBytes(24).toString("base64url");
  private readonly tunnels = new Set<Socket>();
  readonly auditLog: EgressAuditEntry[] = [];

  constructor(
    private readonly policy: NetworkPolicy | null | undefined,
    options: EgressProxyOptions = {},
  ) {
    this.host = options.listenHost ?? "127.0.0.1";
    this.serverUrls = (options.serverUrls ?? []).map((url) => new URL(url));
    this.trustsAllowedHosts = options.trustsAllowedHosts ?? false;
    const trusted = this.trustsAllowedHosts ? (policy?.allowedHosts ?? []) : [];
    this.privateHosts = new Set([...(options.privateHosts ?? []), ...trusted].map(normalizeHost));
  }

  get port(): number {
    return this.boundPort;
  }

  /** The address to give to clients, with the password. `origin` is where they reach this proxy. */
  getUrl(origin = `http://${this.host}:${this.boundPort}`): string {
    return origin.replace("://", `://${USER}:${this.password}@`);
  }

  /** The `serverUrls` as seen by a sandbox that reaches this proxy at `origin`. */
  getServerUrls(origin: string): string[] {
    // In the path, because these requests go around the proxy settings that hold the password.
    const base = `${origin}${SERVER_PATH}${this.password}/`;
    return this.serverUrls.map((url, i) => `${base}${i}${url.pathname}`);
  }

  private hasPassword(req: IncomingMessage): boolean {
    const [scheme = "", value = ""] = (req.headers["proxy-authorization"] ?? "").split(" ");
    const given = scheme.toLowerCase() === "basic" ? Buffer.from(value, "base64").toString() : "";
    return isSame(given, `${USER}:${this.password}`);
  }

  async start(): Promise<void> {
    if (this.server) return;

    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void this.handleHttpRequest(req, res);
    });

    this.server.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
      void this.handleConnect(req, clientSocket, head);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, this.host, () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    for (const socket of this.tunnels) socket.destroy();
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private record(host: string, port: number, method: string, allowed: boolean): void {
    this.auditLog.push({
      host: normalizeHost(host),
      port,
      method,
      allowed,
      ts: new Date().toISOString(),
    });
  }

  /** The part of the server a request is for, if the sandbox may call it. */
  private findServerUrl(requested: URL, isDirect: boolean): URL | undefined {
    const matches = (url: URL, path: string) =>
      path === url.pathname || (url.pathname.endsWith("/") && path.startsWith(url.pathname));

    if (!isDirect) {
      const isOpen = this.serverUrls.some(
        (url) => url.origin === requested.origin && matches(url, requested.pathname),
      );
      return isOpen ? requested : undefined;
    }

    const [, password = "", index = "", path = ""] =
      /^\/server\/([^/]+)\/(\d+)(\/.*)$/.exec(requested.pathname) ?? [];
    if (!isSame(password, this.password)) return undefined;
    const url = this.serverUrls[Number(index || -1)];
    return url && matches(url, path) ? new URL(url.origin + path + requested.search) : undefined;
  }

  /** Where to connect for `host`, or why that isn't allowed. */
  private async authorize(host: string): Promise<{ addresses: string[] } | { refusal: string }> {
    if (!isHostAllowed(host, this.policy)) {
      return { refusal: `Egress blocked by factory networkPolicy for host: ${host}\n` };
    }
    const addresses = await resolveAllowedAddresses(host, {
      allowPrivate: this.privateHosts.has(host),
    });
    if (addresses.length > 0) return { addresses };
    const fix = this.trustsAllowedHosts
      ? "add it to allowedHosts or DEEPFACTORY_SANDBOX_PRIVATE_HOSTS"
      : "the server's owner has to add it to DEEPFACTORY_SANDBOX_PRIVATE_HOSTS";
    return {
      refusal: `Egress blocked: ${host} is on a private network, or is the DeepFactory server itself. If agents need it, ${fix}.\n`,
    };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, text: string) => {
      if (!res.headersSent) res.writeHead(status, { "content-type": "text/plain" });
      res.end(text);
    };

    // A client that was told not to use the proxy for this address sends only the path.
    const isDirect = req.url?.startsWith("/") === true;
    if (!req.url || !URL.canParse(req.url, isDirect ? "http://proxy" : undefined)) {
      reply(400, "Invalid proxy URL");
      return;
    }
    if (!isDirect && !this.hasPassword(req)) {
      res.setHeader("proxy-authenticate", CHALLENGE);
      reply(407, NEEDS_PASSWORD);
      return;
    }
    const parsed = new URL(req.url, isDirect ? "http://proxy" : undefined);
    const method = req.method ?? "GET";

    const serverUrl = this.findServerUrl(parsed, isDirect);
    if (serverUrl) {
      this.record(serverUrl.hostname, getPort(serverUrl), method, true);
      this.forward(req, res, serverUrl, serverUrl.hostname);
      return;
    }
    if (isDirect) {
      reply(403, "This part of the DeepFactory server isn't open to sandboxes.\n");
      return;
    }

    try {
      const host = normalizeHost(parsed.hostname);
      const target = await this.authorize(host);
      const allowed = "addresses" in target;
      this.record(host, getPort(parsed), method, allowed);
      if (allowed) this.forward(req, res, parsed, target.addresses[0]!);
      else reply(403, target.refusal);
    } catch (err) {
      reply(502, `Upstream proxy error: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  private forward(req: IncomingMessage, res: ServerResponse, url: URL, address: string): void {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const { "proxy-authorization": _password, ...headers } = req.headers;
    const upstream = send(
      {
        hostname: address,
        port: getPort(url),
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers: { ...headers, host: url.host },
        ...(url.protocol === "https:" ? { servername: url.hostname } : {}),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`Upstream proxy error: ${err.message}\n`);
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }

  private async handleConnect(
    req: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ): Promise<void> {
    const authority = req.url ?? "";
    const lastColon = authority.lastIndexOf(":");
    const rawHost = lastColon > 0 ? authority.slice(0, lastColon) : authority;
    const port = lastColon > 0 ? Number(authority.slice(lastColon + 1)) || 443 : 443;
    const host = normalizeHost(rawHost);

    this.tunnels.add(clientSocket);
    clientSocket.on("close", () => this.tunnels.delete(clientSocket));
    clientSocket.on("error", () => clientSocket.destroy());

    const refuse = (status: string, text: string, header = "") => {
      const length = Buffer.byteLength(text);
      clientSocket.end(
        `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${length}\r\n${header}Connection: close\r\n\r\n${text}`,
      );
    };
    if (!this.hasPassword(req)) {
      // Git only sends its password once it has been asked for one.
      refuse("407 Proxy Authentication Required", NEEDS_PASSWORD, `Proxy-Authenticate: ${CHALLENGE}\r\n`);
      return;
    }
    let upstreamSocket: Socket | undefined;
    try {
      const target = await this.authorize(host);
      const allowed = "addresses" in target;
      this.record(host, port, "CONNECT", allowed);
      if (!allowed) {
        refuse("403 Forbidden", target.refusal);
        return;
      }
      upstreamSocket = await connectToFirst(target.addresses, port);
    } catch (err) {
      refuse("502 Bad Gateway", `${err instanceof Error ? err.message : String(err)}\n`);
      return;
    }

    const upstream = upstreamSocket;
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
    if (clientSocket.destroyed) {
      upstream.destroy();
      return;
    }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  }
}

function getPort(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}

async function connectToFirst(addresses: string[], port: number): Promise<Socket> {
  let lastError: unknown;
  for (const address of addresses) {
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = netConnect(port, address);
        socket.setTimeout(10_000, () => socket.destroy(new Error(`Timed out connecting to ${address}`)));
        socket.once("error", reject);
        socket.once("connect", () => {
          socket.setTimeout(0);
          socket.off("error", reject);
          resolve(socket);
        });
      });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
