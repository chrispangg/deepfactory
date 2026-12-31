import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";
import { classifyFetchError } from "../src/cli-error.ts";
import { compileJq } from "../src/jq.ts";
import { requireConfirmation } from "../src/safety.ts";
import { requestRemoteServer } from "../src/server-api.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function captureCli(argv: string[], env: Record<string, string | undefined> = {}) {
  let stdout = "";
  let stderr = "";
  const saved: Array<[string, string | undefined]> = [];
  for (const [key, value] of Object.entries(env)) {
    saved.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const code = await runCli(argv, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    return { code, stdout, stderr };
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function startFakeServer(handler: (req: Request, url: URL) => Response | Promise<Response>) {
  const requests: Array<{ method: string; path: string; headers: Headers; body: string }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "HEAD") return new Response();
      const url = new URL(req.url);
      requests.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers: req.headers,
        body: req.method === "GET" ? "" : await req.text(),
      });
      return handler(req, url);
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

async function spawnCliWithStdin(
  argv: string[],
  stdin: string,
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = resolve(import.meta.dir, "../src/index.ts");
  const proc = Bun.spawn([cli, ...argv], {
    cwd: SAMPLE_FACTORY,
    env: {
      ...process.env,
      HOME: join(tmpdir(), "deepfactory-no-home"),
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("CLI foundation: parser, did-you-mean, and --factory-dir", () => {
  test("unknown commands and flags suggest the closest valid command or flag", async () => {
    const typoCommand = await captureCli(["valiate", SAMPLE_FACTORY]);
    expect(typoCommand.code).toBe(1);
    expect(typoCommand.stderr).toContain("Unknown command 'valiate'");
    expect(typoCommand.stderr).toContain("Did you mean 'validate'?");

    const typoFlag = await captureCli(["validate", SAMPLE_FACTORY, "--factroy-dir", SAMPLE_FACTORY]);
    expect(typoFlag.code).toBe(1);
    expect(typoFlag.stderr).toContain("has no --factroy-dir");
    expect(typoFlag.stderr).toContain("Did you mean '--factory-dir'?");
  });

  test("--factory-dir is canonical, --dir is an alias, and legacy --factory <path> warns with JSON notices", async () => {
    const canonical = await captureCli(["validate", "--factory-dir", SAMPLE_FACTORY, "--format", "json"]);
    expect(canonical.code).toBe(0);
    expect(JSON.parse(canonical.stdout).factoryName).toBe("acme-engineering");

    const alias = await captureCli(["validate", "--dir", SAMPLE_FACTORY, "--json"]);
    expect(alias.code).toBe(0);
    expect(JSON.parse(alias.stdout).factoryName).toBe("acme-engineering");

    const legacyText = await captureCli(["validate", "--factory", SAMPLE_FACTORY]);
    expect(legacyText.code).toBe(0);
    expect(legacyText.stdout).toContain("Valid Open Factory Spec v0.2.0");
    expect(legacyText.stderr).toContain("--factory <path> is deprecated");
    expect(legacyText.stderr).toContain("--factory-dir <path>");

    const legacyJson = await captureCli(["validate", "--factory", SAMPLE_FACTORY, "--json"]);
    expect(legacyJson.code).toBe(0);
    expect(JSON.parse(legacyJson.stdout).factoryName).toBe("acme-engineering");
    const notices = legacyJson.stderr
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { deprecated: string; replacement: string; removeIn: string });
    expect(notices).toEqual([
      {
        deprecated: "--factory <path>",
        replacement: "--factory-dir <path>",
        removeIn: "next major",
      },
    ]);

    const reserved = await captureCli(["validate", "--factory", "my-factory"]);
    expect(reserved.code).toBe(1);
    expect(reserved.stderr).toContain("reserved");
    expect(reserved.stderr).toContain("--factory-dir");

    const reservedRemote = await captureCli(["agent", "list", "--factory", "my-factory"]);
    expect(reservedRemote.code).toBe(1);
    expect(reservedRemote.stderr).toContain("--factory is reserved");
  });
});

describe("CLI foundation: exit codes and error contract", () => {
  test("legacy exit codes stay unchanged while --exit-codes=agent / env map failures", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "deepfactory-cli-invalid-"));
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    writeFileSync(join(tmp, "factory.yaml"), 'schemaVersion: "0.2.0"\nname: broken\n');

    const legacyInvalid = await captureCli(["validate", tmp]);
    expect(legacyInvalid.code).toBe(1);
    const agentInvalid = await captureCli(["validate", tmp, "--exit-codes=agent"]);
    expect(agentInvalid.code).toBe(1);

    const legacyUsage = await captureCli(["send"]);
    expect(legacyUsage.code).toBe(2);
    const agentUsage = await captureCli(["send", "--exit-codes=agent"]);
    expect(agentUsage.code).toBe(1);
    const envUsage = await captureCli(["send"], { DEEPFACTORY_EXIT_CODES: "agent" });
    expect(envUsage.code).toBe(1);
    const flagWins = await captureCli(["send", "--exit-codes", "legacy"], {
      DEEPFACTORY_EXIT_CODES: "agent",
    });
    expect(flagWins.code).toBe(2);

    const badMode = await captureCli(["validate", SAMPLE_FACTORY, "--exit-codes", "sometimes"]);
    expect(badMode.code).toBe(1);
    expect(badMode.stderr).toContain("--exit-codes must be 'legacy' or 'agent'");
  });

  test("HTTP statuses, timeout, network, and JSON stderr map to typed failure kinds", async () => {
    const cases: Array<{
      name: string;
      status?: number;
      body?: object;
      headers?: Record<string, string>;
      agentCode: number;
      contains: string;
    }> = [
      {
        name: "401 auth",
        status: 401,
        body: { error: "Authentication required." },
        agentCode: 2,
        contains: "DEEPFACTORY_API_TOKEN",
      },
      {
        name: "403 scope/role",
        status: 403,
        body: { error: "Forbidden: factory role 'manager' cannot answer gates.", code: "GATE_APPROVAL_REQUIRES_HUMAN" },
        agentCode: 2,
        contains: "owner/approver",
      },
      { name: "404 not found", status: 404, body: { error: "Run 'missing' not found." }, agentCode: 3, contains: "not found" },
      {
        name: "409 conflict",
        status: 409,
        body: { error: "Version conflict.", currentVersion: 3 },
        agentCode: 4,
        contains: "--expected-version 3",
      },
      {
        name: "429 rate limited",
        status: 429,
        body: { error: "Slow down." },
        headers: { "retry-after": "2" },
        agentCode: 7,
        contains: "Wait 2s",
      },
      { name: "500 unavailable", status: 500, body: { error: "boom" }, agentCode: 6, contains: "Try again later" },
    ];
    for (const scenario of cases) {
      const fake = startFakeServer(
        () =>
          new Response(JSON.stringify(scenario.body ?? {}), {
            status: scenario.status,
            headers: { "content-type": "application/json", ...(scenario.headers ?? {}) },
          }),
      );
      const legacy = await captureCli([
        "agent",
        "list",
        "--server",
        fake.url,
        "--token",
        "legacy-token-value",
      ]);
      expect({ name: scenario.name, code: legacy.code }).toEqual({ name: scenario.name, code: 1 });

      const agent = await captureCli([
        "agent",
        "list",
        "--server",
        fake.url,
        "--token",
        "super-secret-token",
        "--format",
        "json",
        "--exit-codes=agent",
      ]);
      expect({ name: scenario.name, code: agent.code }).toEqual({
        name: scenario.name,
        code: scenario.agentCode,
      });
      expect(agent.stdout).toBe("");
      const errorLines = agent.stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(errorLines[0]).toMatchObject({ deprecated: "deepfactory agent list" });
      const errorObject = errorLines.at(-1) as {
        error: string;
        code: string;
        exitCode: number;
        nextCommand?: string;
      };
      expect(errorObject.exitCode).toBe(scenario.agentCode);
      expect(errorObject.error).toContain(scenario.contains);
      expect(agent.stderr).not.toContain("super-secret-token");
    }

    // Network failure -> unavailable (6) in agent mode, legacy 1 for agent commands.
    const closed = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const closedUrl = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    const networkLegacy = await captureCli(["agent", "list", "--server", closedUrl]);
    expect(networkLegacy.code).toBe(1);
    expect(networkLegacy.stderr).toContain("Can't reach");
    const networkAgent = await captureCli([
      "agent",
      "list",
      "--server",
      closedUrl,
      "--exit-codes=agent",
      "--format",
      "json",
    ]);
    expect(networkAgent.code).toBe(6);
    const networkLines = networkAgent.stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(networkLines.at(-1)).toMatchObject({ code: "UNAVAILABLE", exitCode: 6 });

    // Request timeout -> timeout kind (5) in agent mode.
    const hanging = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
    cleanups.push(() => hanging.stop(true));
    let timeoutError: unknown;
    try {
      await requestRemoteServer(
        {
          serverUrl: `http://127.0.0.1:${hanging.port}`,
          serverHeaders: () => ({}),
          name: "hanging",
          isRemote: false,
        },
        "/api/v1/runs",
        { timeoutMs: 30, legacyExitCode: 1 },
      );
    } catch (err) {
      timeoutError = err;
    }
    expect((timeoutError as { kind?: string }).kind).toBe("timeout");
    expect(classifyFetchError(new DOMException("timed out", "TimeoutError"))).toBe("timeout");
  });

  test("secret tokens echoed by the server are redacted from errors", async () => {
    const fake = startFakeServer(
      () =>
        new Response(JSON.stringify({ error: "bad token super-secret-token rejected" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );
    const result = await captureCli([
      "agent",
      "list",
      "--server",
      fake.url,
      "--token",
      "super-secret-token",
      "--format",
      "json",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain("super-secret-token");
    expect(result.stderr).toContain("***");
  });
});

describe("CLI foundation: JSON contract, --jq, cursors, and notices", () => {
  test("empty JSON lists print [] and --format json works without --json", async () => {
    const fake = startFakeServer(() => Response.json({ runs: [] }));
    const json = await captureCli(["agent", "list", "--server", fake.url, "--format", "json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual([]);
    const text = await captureCli(["agent", "list", "--server", fake.url]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("No cloud agent runs found.");
  });

  test("--jq supports documented filters and validates before making a request", async () => {
    const fake = startFakeServer((_req, url) => {
      if (url.pathname === "/api/v1/runs/run-one") {
        return Response.json({ id: "run-one", status: "queued" });
      }
      return Response.json({
        items: [
          { id: "a", status: "queued", taskKey: "DF-1" },
          { id: "b", status: "done", taskKey: "DF-2" },
          { id: "c", status: "queued", taskKey: "DF-3" },
        ],
      });
    });
    const ids = await captureCli([
      "api",
      "GET",
      "/api/v1/runs",
      "--server",
      fake.url,
      "--jq",
      ".items[].id",
    ]);
    expect(ids.code).toBe(0);
    expect(ids.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual(["a", "b", "c"]);

    const queued = await captureCli([
      "api",
      "GET",
      "/api/v1/runs",
      "--server",
      fake.url,
      "--jq",
      '.items[] | select(.status == "queued") | .taskKey',
    ]);
    expect(queued.code).toBe(0);
    expect(queued.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual(["DF-1", "DF-3"]);

    const object = await captureCli([
      "api",
      "GET",
      "/api/v1/runs/run-one",
      "--server",
      fake.url,
      "--jq",
      "{id, status}",
    ]);
    expect(object.code).toBe(0);
    expect(JSON.parse(object.stdout)).toEqual({ id: "run-one", status: "queued" });

    const identity = await captureCli([
      "api",
      "GET",
      "/api/v1/runs/run-one",
      "--server",
      fake.url,
      "--jq",
      ".",
    ]);
    expect(identity.code).toBe(0);
    expect(JSON.parse(identity.stdout)).toEqual({ id: "run-one", status: "queued" });

    const before = fake.requests.length;
    const invalid = await captureCli([
      "api",
      "GET",
      "/api/v1/runs",
      "--server",
      fake.url,
      "--jq",
      ".items[] | select(",
      "--exit-codes=agent",
    ]);
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("Invalid --jq expression");
    expect(fake.requests.length).toBe(before);
    expect(() => compileJq(".items[] | select(.status == ")).toThrow();
  });

  test("agent list paginates with --cursor and emits machine/text truncation notices on stderr", async () => {
    const fake = startFakeServer((_req, url) => {
      if (url.searchParams.get("cursor") === "next-token") {
        return Response.json({ runs: [{ id: "run-2", status: "succeeded", harnessType: "mock", title: "Two" }] });
      }
      return Response.json({
        runs: [{ id: "run-1", status: "succeeded", harnessType: "mock", title: "One" }],
        nextCursor: "next-token",
      });
    });
    const json = await captureCli([
      "agent",
      "list",
      "--server",
      fake.url,
      "--limit",
      "1",
      "--format",
      "json",
    ]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual([
      { id: "run-1", status: "succeeded", harnessType: "mock", title: "One" },
    ]);
    const stderrLines = json.stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(stderrLines[0]).toMatchObject({ deprecated: "deepfactory agent list" });
    expect(stderrLines.at(-1)).toEqual({ notice: "more_results", nextCursor: "next-token" });

    const text = await captureCli(["agent", "list", "--server", fake.url, "--limit", "1"]);
    expect(text.code).toBe(0);
    expect(text.stderr).toContain("deepfactory agent list is deprecated");
    expect(text.stderr).toContain("More: deepfactory agent list --cursor next-token");

    const next = await captureCli([
      "agent",
      "list",
      "--server",
      fake.url,
      "--cursor",
      "next-token",
      "--format",
      "json",
    ]);
    expect(next.code).toBe(0);
    expect(fake.requests.at(-1)!.path).toContain("cursor=next-token");
    expect(JSON.parse(next.stdout).map((r: { id: string }) => r.id)).toEqual(["run-2"]);
  });
});

describe("CLI foundation: api escape hatch and catalog", () => {
  test("api info lists the catalog, shows operation details, and suggests unknown operations", async () => {
    const all = await captureCli(["api", "info", "--format", "json"]);
    expect(all.code).toBe(0);
    const catalog = JSON.parse(all.stdout) as Array<{
      operation: string;
      method: string;
      path: string;
      auth: string;
      body?: Record<string, string>;
      query?: Record<string, string>;
      next?: string[];
    }>;
    expect(catalog.length).toBeGreaterThan(30);
    expect(catalog.some((entry) => entry.path === "/api/v1/factories" && entry.method === "POST")).toBe(true);
    expect(catalog.some((entry) => entry.path === "/api/v1/factories/:id/documents")).toBe(true);
    expect(catalog.some((entry) => entry.path === "/api/v1/runs/:id/followups")).toBe(true);
    expect(catalog.some((entry) => entry.path === "/api/gates/:id/respond")).toBe(true);
    expect(catalog.some((entry) => entry.path === "/api/version")).toBe(true);
    expect(catalog.some((entry) => entry.path === "/api/health")).toBe(true);

    const create = await captureCli(["api", "info", "runs.create", "--format", "json"]);
    expect(create.code).toBe(0);
    expect(JSON.parse(create.stdout)).toMatchObject({
      operation: "runs.create",
      method: "POST",
      path: "/api/v1/runs",
      body: expect.objectContaining({ prompt: expect.any(String) }),
      next: expect.arrayContaining([expect.stringContaining("deepfactory")]),
    });

    const text = await captureCli(["api", "info", "factories.list"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("factories.list: GET /api/v1/factories");
    expect(text.stdout).toContain("Auth:");

    const unknown = await captureCli(["api", "info", "factories.lst"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("Unknown API operation");
    expect(unknown.stderr).toContain("Did you mean");
    expect(unknown.stderr).toContain("factories.list");
  });

  test("api sends method/path/query/headers/body/idempotency/auth and refuses redirects", async () => {
    const fake = startFakeServer(() => Response.json({ ok: true, factory: { id: "ws-1" } }));
    const result = await captureCli([
      "api",
      "POST",
      "/api/v1/factories",
      "--body",
      '{"name":"CLI created"}',
      "--query",
      "dry=1",
      "--query",
      "trace=yes",
      "--header",
      "x-trace=abc",
      "--idempotency-key",
      "api-key-1",
      "--server",
      fake.url,
      "--token",
      "api-secret-token",
      "--format",
      "json",
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, factory: { id: "ws-1" } });
    const request = fake.requests.at(-1)!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/api/v1/factories?dry=1&trace=yes");
    expect(request.headers.get("authorization")).toBe("Bearer api-secret-token");
    expect(request.headers.get("idempotency-key")).toBe("api-key-1");
    expect(request.headers.get("x-trace")).toBe("abc");
    expect(JSON.parse(request.body)).toEqual({ name: "CLI created" });
    expect(result.stdout + result.stderr).not.toContain("api-secret-token");
    expect(result.stdout + result.stderr).not.toContain("api-key-1");

    const ifNotExists = await captureCli([
      "api",
      "POST",
      "/api/v1/factories",
      "--body",
      '{"name":"Existing"}',
      "--if-not-exists",
      "--server",
      fake.url,
      "--format",
      "json",
    ]);
    expect(ifNotExists.code).toBe(0);
    expect(fake.requests.at(-1)!.path).toBe("/api/v1/factories?ifNotExists=true");

    // --body - reads JSON from stdin.
    const fromStdin = await spawnCliWithStdin(
      ["api", "POST", "/api/v1/factories", "--body", "-", "--server", fake.url, "--format", "json"],
      '{"name":"From stdin"}',
    );
    expect(fromStdin.code).toBe(0);
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({ name: "From stdin" });

    // Redirects are refused and the target gets nothing.
    const target = startFakeServer(() => Response.json({ shouldNotReach: true }));
    const redirector = startFakeServer(
      () => new Response(null, { status: 307, headers: { location: `${target.url}/api/v1/factories` } }),
    );
    const moved = await captureCli([
      "api",
      "GET",
      "/api/v1/factories",
      "--server",
      redirector.url,
      "--token",
      "secret-redirect-token",
    ]);
    expect(moved.code).toBe(1);
    expect(moved.stderr).toContain("redirects to");
    expect(target.requests).toEqual([]);
    expect(moved.stderr).not.toContain("secret-redirect-token");
  });
});

describe("CLI foundation: idempotency keys and destructive safety", () => {
  test("agent run creates send an Idempotency-Key and print a reusable key only on ambiguous failures", async () => {
    const success = startFakeServer(() => Response.json({ run: { id: "run-1", status: "succeeded" } }, { status: 202 }));
    const ok = await captureCli([
      "agent",
      "run",
      "Ship it",
      "--server",
      success.url,
      "--token",
      "run-secret-token",
      "--harness",
      "mock",
      "--format",
      "json",
    ]);
    expect(ok.code).toBe(0);
    const key = success.requests.at(-1)!.headers.get("idempotency-key");
    expect(key).toStartWith("cli-");
    expect(ok.stdout).not.toContain(key);
    expect(ok.stderr).not.toContain(key);
    expect(ok.stdout + ok.stderr).not.toContain("run-secret-token");

    const failing = startFakeServer(() => new Response(JSON.stringify({ error: "down" }), { status: 503 }));
    const failed = await captureCli([
      "agent",
      "run",
      "Ship it",
      "--server",
      failing.url,
      "--token",
      "run-secret-token",
      "--format",
      "json",
      "--exit-codes=agent",
    ]);
    expect(failed.code).toBe(6);
    const usedKey = failing.requests.at(-1)!.headers.get("idempotency-key")!;
    expect(usedKey).toStartWith("cli-");
    expect(failed.stderr).toContain(usedKey);
    expect(failed.stderr).toContain("--idempotency-key");
    expect(failed.stderr).toContain("It may have started");
    expect(failed.stderr).not.toContain("run-secret-token");

    // A supplied key (flag or env) is reused instead of generated.
    const supplied = startFakeServer(() => Response.json({ run: { id: "run-2", status: "succeeded" } }));
    const withFlag = await captureCli([
      "agent",
      "run",
      "Ship it",
      "--server",
      supplied.url,
      "--idempotency-key",
      "my-retry-key",
    ]);
    expect(withFlag.code).toBe(0);
    expect(supplied.requests.at(-1)!.headers.get("idempotency-key")).toBe("my-retry-key");

    const withEnv = await captureCli(
      ["agent", "run", "Ship it", "--server", supplied.url],
      { DEEPFACTORY_IDEMPOTENCY_KEY: "env-retry-key" },
    );
    expect(withEnv.code).toBe(0);
    expect(supplied.requests.at(-1)!.headers.get("idempotency-key")).toBe("env-retry-key");
  });

  test("destructive confirmation refuses non-TTY and piped y unless --yes is passed", async () => {
    await expect(requireConfirmation({}, { action: "delete task DF-1" })).rejects.toThrow(
      /Refusing to delete task DF-1 without --yes/,
    );
    await expect(requireConfirmation({ yes: true }, { action: "delete task DF-1" })).resolves.toBeUndefined();

    const safetyModule = resolve(import.meta.dir, "../src/safety.ts");
    const script = `import { requireConfirmation } from ${JSON.stringify(safetyModule)};
try {
  await requireConfirmation({}, { action: "delete task DF-1" });
  console.log("ALLOWED");
} catch (err) {
  console.log("REFUSED:" + err.message);
}`;
    const piped = Bun.spawnSync(["bun", "-e", script], {
      stdin: new Blob(["y\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(piped.stdout.toString()).toContain("REFUSED:Refusing to delete task DF-1 without --yes");
    const forced = Bun.spawnSync(
      ["bun", "-e", script.replace("requireConfirmation({}", "requireConfirmation({ yes: true }")],
      { stdin: new Blob(["n\n"]), stdout: "pipe", stderr: "pipe" },
    );
    expect(forced.stdout.toString()).toContain("ALLOWED");
  });
});
