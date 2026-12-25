import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP, type Socket } from "node:net";
import type { NetworkPolicy } from "@specfoundry/spec";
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

/** Paths under this one lead to `serverUrls`, by position: `/server/0/...` is the first. */
const SERVER_PATH = "/server/";

export interface EgressProxyOptions {
  listenHost?: string;
  /** What the sandbox may call on the server. See `SandboxAllocateRequest.serverUrls`. */
  serverUrls?: string[];
  /** Hosts that may be on a private network, besides the ones in `allowedHosts`. */
  privateHosts?: string[];
}

export class EgressProxy {
  private server: Server | null = null;
  private boundPort = 0;
  private readonly host: string;
  private readonly serverUrls: URL[];
  private readonly privateHosts: Set<string>;
  private readonly tunnels = new Set<Socket>();
  readonly auditLog: EgressAuditEntry[] = [];

  constructor(
    private readonly policy: NetworkPolicy | null | undefined,
    options: EgressProxyOptions = {},
  ) {
    this.host = options.listenHost ?? "127.0.0.1";
    this.serverUrls = (options.serverUrls ?? []).map((url) => new URL(url));
    this.privateHosts = new Set(
      [...(options.privateHosts ?? []), ...(policy?.allowedHosts ?? [])].map(normalizeHost),
    );
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  /** The `serverUrls` as seen by a sandbox that reaches this proxy at `proxyUrl`. */
  getServerUrls(proxyUrl: string): string[] {
    return this.serverUrls.map((url, i) => `${proxyUrl}${SERVER_PATH}${i}${url.pathname}`);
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
  private findServerUrl(requested: URL): URL | undefined {
    const matches = (url: URL, path: string) =>
      path === url.pathname || (url.pathname.endsWith("/") && path.startsWith(url.pathname));

    const direct = this.serverUrls.find(
      (url) => url.origin === requested.origin && matches(url, requested.pathname),
    );
    if (direct) return requested;

    const [, index = "", path = ""] = /^\/server\/(\d+)(\/.*)$/.exec(requested.pathname) ?? [];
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
    return {
      refusal: `Egress blocked: ${host} is on a private network, or is the SpecFoundry server itself. If agents need it, add it to allowedHosts or SPECFOUNDRY_SANDBOX_PRIVATE_HOSTS.\n`,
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
    const parsed = new URL(req.url, isDirect ? "http://proxy" : undefined);
    const method = req.method ?? "GET";

    const serverUrl = this.findServerUrl(parsed);
    if (serverUrl) {
      this.record(serverUrl.hostname, getPort(serverUrl), method, true);
      this.forward(req, res, serverUrl, serverUrl.hostname);
      return;
    }
    if (isDirect) {
      reply(403, "This part of the SpecFoundry server isn't open to sandboxes.\n");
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
    const upstream = send(
      {
        hostname: address,
        port: getPort(url),
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers: { ...req.headers, host: url.host },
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

    const refuse = (status: string, text: string) => {
      clientSocket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${text}`);
    };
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
