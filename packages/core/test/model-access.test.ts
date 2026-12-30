import { describe, expect, test } from "bun:test";
import type { SandboxHandle, SandboxProvider } from "@deepagentsdk/factory-protocol";
import { MODEL_CALLED_BY_AGENT, ModelConnector, PiHarnessAdapter } from "../src/index.ts";
import { ModelSession } from "../src/model-gateway.ts";

const SECRET = "dsk-stored-0123456789abcdef9f3c";

function createSession() {
  return new ModelSession(
    "run-1",
    "http://127.0.0.1:4310/api/v1/runs/run-1/models/",
    async () => {},
    async () => {},
    true,
  );
}

function createSandbox(onTest: () => void) {
  const sandbox = {
    capabilities: { containerIsolation: false },
    async putFiles() {},
    async *execStream(_handle: unknown, req: { cmd: string[] }) {
      if (req.cmd[0] === "env") {
        yield { stream: "stdout" as const, data: "PATH=/usr/bin\nHOME=/root\n" };
      } else if (req.cmd[0] !== "rm") {
        onTest();
      }
      yield { stream: "exit" as const, data: "0" };
    },
  };
  return sandbox as unknown as Parameters<ModelConnector["connect"]>[0]["sandbox"];
}

describe("ModelConnector connectivity tests", () => {
  test("run for each sandbox even when they share a targetRef", async () => {
    const session = createSession();
    const harness = new PiHarnessAdapter();
    const connector = new ModelConnector();
    let tests = 0;
    const sandbox = createSandbox(() => {
      tests += 1;
      session.takeTestCall();
    });
    const connect = (sandboxId: string) =>
      connector.connect({
        session,
        sessionUrl: "http://127.0.0.1:4310/api/v1/runs/run-1/models/",
        harness,
        sandbox,
        handle: { rootDir: "/work", sandboxId } as unknown as SandboxHandle,
        targetRef: "computesdk:pi",
        authEnv: { DEEPSEEK_API_KEY: SECRET },
        model: "deepseek/deepseek-flash",
      });

    expect((await connect("sandbox-1")).warning).toBeUndefined();
    expect((await connect("sandbox-2")).warning).toBeUndefined();
    expect(tests).toBe(2);

    // The same sandbox keeps the result of its own test.
    expect((await connect("sandbox-2")).warning).toBeUndefined();
    expect(tests).toBe(2);
  });

  test("stages the connectivity test with the writable runtime-dir fallback", async () => {
    const session = createSession();
    const harness = new PiHarnessAdapter();
    const connector = new ModelConnector();
    const putAttempts: string[][] = [];
    const systemPromptPaths: string[] = [];
    const rmArgs: string[][] = [];
    const sandbox = {
      capabilities: { containerIsolation: false },
      async putFiles(_handle: unknown, files: Record<string, string>) {
        const paths = Object.keys(files);
        putAttempts.push(paths);
        if (paths.some((path) => path.includes("/run/factory/pi/"))) {
          throw new Error("daemond: write /run/factory/pi/system-prompt.md: permission denied");
        }
      },
      async *execStream(_handle: unknown, req: { cmd: string[] }) {
        if (req.cmd[0] === "env") {
          yield { stream: "stdout" as const, data: "PATH=/usr/bin\nHOME=/root\n" };
        } else if (req.cmd[0] === "rm") {
          rmArgs.push(req.cmd);
        } else if (req.cmd[0] !== "sh") {
          const promptIndex = req.cmd.indexOf("--append-system-prompt");
          if (promptIndex !== -1) systemPromptPaths.push(req.cmd[promptIndex + 1]!);
          session.takeTestCall();
        }
        yield { stream: "exit" as const, code: 0 };
      },
    } as unknown as Parameters<ModelConnector["connect"]>[0]["sandbox"];

    const access = await connector.connect({
      session,
      sessionUrl: "http://127.0.0.1:4310/api/v1/runs/run-1/models/",
      harness,
      sandbox,
      handle: { rootDir: "/work", sandboxId: "sandbox-1" } as unknown as SandboxHandle,
      targetRef: "computesdk:pi",
      authEnv: { DEEPSEEK_API_KEY: SECRET },
      model: "deepseek/deepseek-flash",
    });

    expect(access.warning).toBeUndefined();
    expect(access.endpoints).toBeDefined();
    expect(putAttempts).toHaveLength(2);
    expect(putAttempts[0]!.some((path) => path.endsWith("/run/factory/pi/system-prompt.md"))).toBe(true);
    expect(putAttempts[1]!.some((path) => path.endsWith("/tmp/.deepfactory/pi/system-prompt.md"))).toBe(true);
    expect(systemPromptPaths).toEqual(["/work/tmp/.deepfactory/pi/system-prompt.md"]);
    expect(rmArgs.some((args) => args.includes("/work/tmp/.deepfactory/pi/sessions"))).toBe(true);
  });

  test("fall back to direct keys with a warning that keeps only the gateway host", async () => {
    const session = createSession();
    const harness = new PiHarnessAdapter();
    const connector = new ModelConnector();
    const sandbox = createSandbox(() => {
      throw new Error("Connection error.: AggregateError (ECONNREFUSED)");
    });
    const access = await connector.connect({
      session,
      sessionUrl: "https://user:gateway-password@gateway.example.com:8443/model-gateway/run-1/",
      harness,
      sandbox,
      handle: { rootDir: "/work", sandboxId: "sandbox-1" } as unknown as SandboxHandle,
      targetRef: "computesdk:pi",
      authEnv: { DEEPSEEK_API_KEY: SECRET },
      model: "deepseek/deepseek-flash",
    });

    expect(access.endpoints).toBeUndefined();
    expect(access.authEnv).toEqual({ DEEPSEEK_API_KEY: SECRET });
    expect(access.warning?.code).toBe(MODEL_CALLED_BY_AGENT);
    expect(access.reason).toContain("gateway.example.com:8443");
    expect(access.warning?.message).toContain("gateway.example.com:8443");
    expect(access.warning?.message).not.toContain("gateway-password");
    expect(access.warning?.message).not.toContain("/model-gateway/");
    expect(session.findRoute("deepseek")).toBeUndefined();
  });
});
