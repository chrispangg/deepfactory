import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import type { NetworkPolicy } from "@specfoundry/spec";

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
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx > -1 && !trimmed.includes("]")) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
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

export class EgressProxy {
  private server: Server | null = null;
  private boundPort = 0;
  private readonly host: string;
  readonly auditLog: EgressAuditEntry[] = [];

  constructor(
    private readonly policy: NetworkPolicy | null | undefined,
    options: { listenHost?: string } = {},
  ) {
    this.host = options.listenHost ?? "127.0.0.1";
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  async start(): Promise<void> {
    if (this.server) return;

    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      this.handleHttpRequest(req, res);
    });

    this.server.on("connect", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
      this.handleConnect(req, clientSocket, head);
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

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!req.url) {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end("Invalid proxy URL");
      return;
    }

    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    const allowed = isHostAllowed(parsed.hostname, this.policy);
    this.record(parsed.hostname, port, req.method ?? "GET", allowed);

    if (!allowed) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end(`Egress blocked by factory networkPolicy for host: ${parsed.hostname}\n`);
      return;
    }

    const upstream = httpRequest(
      {
        hostname: parsed.hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end(`Upstream proxy error: ${err.message}\n`);
    });

    req.pipe(upstream);
  }

  private handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): void {
    const authority = req.url ?? "";
    const lastColon = authority.lastIndexOf(":");
    const rawHost = lastColon > 0 ? authority.slice(0, lastColon) : authority;
    const port = lastColon > 0 ? Number(authority.slice(lastColon + 1)) || 443 : 443;
    const host = normalizeHost(rawHost);

    const allowed = isHostAllowed(host, this.policy);
    this.record(host, port, "CONNECT", allowed);

    if (!allowed) {
      clientSocket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nEgress blocked by factory networkPolicy for host: ${host}\n`,
      );
      clientSocket.destroy();
      return;
    }

    const upstreamSocket = netConnect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on("error", () => {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
    });
    clientSocket.on("error", () => upstreamSocket.destroy());
  }
}
