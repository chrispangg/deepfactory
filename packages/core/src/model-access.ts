import {
  type HarnessAdapter,
  type HarnessModelRequest,
  type ModelEndpoint,
  ModelRouteError,
  resolveInSandbox,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxWarning,
} from "@deepagentsdk/factory-protocol";
import { stageHarnessFiles } from "./harness-runtime-dir.ts";
import type { ModelSession } from "./model-gateway.ts";

export const MODEL_CALLED_BY_AGENT = "MODEL_CALLED_BY_AGENT";

const TEST_TIMEOUT_MS = 60_000;

export interface ConnectModelsRequest {
  session: ModelSession;
  /** The session's address inside the sandbox, if it has one. */
  sessionUrl: string | undefined;
  harness: HarnessAdapter;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  /** Identifies the sandbox image and target, for diagnostics. */
  targetRef: string;
  authEnv: Record<string, string>;
  model?: string;
  signal?: AbortSignal;
}

export interface ModelAccess {
  /** What the agent gets: with `endpoints`, the run's token takes the place of each provider key. */
  authEnv: Record<string, string>;
  /** Set when the server calls the models. Otherwise the agent does, with the real keys. */
  endpoints?: ModelEndpoint[];
  warning?: SandboxWarning;
  /** Why the agent calls its model itself, as the end of a sentence that starts with "because". */
  reason?: string;
}

/** Decides whether the server can call the models for an agent, before anything else is in its sandbox. */
export class ModelConnector {
  /** Setups whose agent has reached the server in a test. */
  private readonly tested = new Set<string>();

  async connect(req: ConnectModelsRequest): Promise<ModelAccess> {
    try {
      return await this.connectToServer(req);
    } catch (err) {
      req.session.setRoutes([]);
      if (!(err instanceof ModelRouteError)) throw err;
      return {
        authEnv: req.authEnv,
        reason: err.message,
        warning: {
          code: MODEL_CALLED_BY_AGENT,
          message: `This agent calls its model itself, because ${err.message}. Whatever it signs in with is inside its sandbox, and its token count is its own.`,
        },
      };
    }
  }

  private async connectToServer(req: ConnectModelsRequest): Promise<ModelAccess> {
    const { session, sessionUrl, harness, handle, authEnv, model } = req;
    const run = this.createRunner(req);
    const env = { ...parseEnv(await run(["env"])), ...authEnv };
    const routes = await harness.findModelRoutes!({ env, run, ...(model ? { model } : {}) });
    if (!sessionUrl) throw new ModelRouteError("its sandbox can't reach the server");

    const targets = routes.map((route) => {
      const key = authEnv[route.keyName];
      if (!key) throw new ModelRouteError(`its key is part of the sandbox image (${route.keyName})`);
      if (!/^[\w-]+$/.test(route.id) || !/^https?:$/.test(URL.parse(route.upstream)?.protocol ?? "")) {
        throw new ModelRouteError(`the address of its provider '${route.id}' isn't one the server can use`);
      }
      return { route, key };
    });
    session.setRoutes(targets);

    const keys = new Set([
      ...targets.map(({ key }) => key),
      ...(harness.environmentAuthKeys ?? []).map((name) => authEnv[name]),
    ]);
    const access = {
      authEnv: Object.fromEntries(
        Object.entries(authEnv).map(([name, value]) => [name, keys.has(value) ? session.token : value]),
      ),
      endpoints: routes.map((route) => ({ ...route, url: `${sessionUrl}${route.id}` })),
    };

    // A test result belongs to one sandbox: another placement can't use the same gateway or tunnel.
    const setup = JSON.stringify([
      req.targetRef,
      handle.sandboxId ?? "",
      handle.rootDir === undefined,
      harness.type,
      routes,
    ]);
    if (!this.tested.has(setup)) {
      try {
        await this.test(req, access);
        this.tested.add(setup);
      } catch (err) {
        if (req.signal?.aborted) throw err;
        const host = modelGatewayHost(sessionUrl);
        if (err instanceof ModelRouteError) {
          throw new ModelRouteError(
            err.message.includes(host) ? err.message : `${err.message} (model gateway at ${host})`,
          );
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw new ModelRouteError(
          `it couldn't reach the model gateway at ${host}${detail ? ` (${detail})` : ""}`,
        );
      }
    }
    return access;
  }

  private createRunner({ sandbox, handle, signal }: ConnectModelsRequest): HarnessModelRequest["run"] {
    return async (cmd, { env, until } = {}) => {
      const found = new AbortController();
      let output = "";
      for await (const chunk of sandbox.execStream(handle, {
        cmd,
        cwd: handle.rootDir ?? "/tmp",
        env,
        signal: anySignal(signal, found.signal),
      })) {
        if (chunk.stream !== "stdout" || found.signal.aborted) continue;
        output += chunk.data;
        const end = until ? output.indexOf("\n", output.indexOf(until)) : -1;
        if (until && output.includes(until) && end !== -1) found.abort();
      }
      signal?.throwIfAborted();
      return output;
    };
  }

  /**
   * Starts the agent once to see that it calls the server. A setting in the image or a wrapper script
   * may send it elsewhere, where the run's token doesn't work.
   */
  private async test(req: ConnectModelsRequest, { authEnv, endpoints }: ModelAccess): Promise<void> {
    const { session, harness, sandbox, handle, model, signal } = req;
    const rootDir = handle.rootDir ? { rootDir: handle.rootDir } : {};
    // Use the same writable runtime-dir fallback as the run itself: on non-root placements,
    // writing to the default /run/factory/<harness> path fails with a permission error.
    const staged = await stageHarnessFiles({
      sandbox,
      handle,
      harness,
      signal,
      build: (activeHarness) =>
        activeHarness.buildStagedFiles({
          systemPrompt: "Say hello.",
          skills: [],
          mcpServers: {},
          modelEndpoints: endpoints,
          ...rootDir,
        }),
    });
    const testHarness = staged.harness;
    const { cmd, env } = testHarness.buildCommand({
      prompt: "Say hello.",
      authEnv,
      modelEndpoints: endpoints,
      containerIsolation: sandbox.capabilities.containerIsolation === true,
      ...(model ? { model } : {}),
      ...rootDir,
    });

    let output = "";
    const reached = new AbortController();
    const endTest = session.startTest(() => reached.abort());
    try {
      for await (const chunk of sandbox.execStream(handle, {
        cmd,
        cwd: handle.rootDir ?? "/tmp",
        env,
        signal: anySignal(signal, reached.signal),
      })) {
        if (chunk.stream !== "exit") output = (output + chunk.data).slice(-2000);
      }
    } finally {
      endTest();
    }
    signal?.throwIfAborted();
    if (!reached.signal.aborted) {
      const said = output.trim().split("\n").at(-1)!.slice(0, 200);
      const host = modelGatewayHost(req.sessionUrl);
      throw new ModelRouteError(`it didn't call the model gateway at ${host} when tested${said ? ` ("${said}")` : ""}`);
    }

    const leftovers = testHarness.sessionStatePaths.map((path) => resolveInSandbox(handle.rootDir, path));
    if (leftovers.length > 0) await this.createRunner(req)(["rm", "-rf", ...leftovers]);
  }
}

/** Only the gateway's host and port are safe to record; paths, queries and credentials stay out. */
function modelGatewayHost(url: string | undefined): string {
  if (!url) return "the model gateway";
  try {
    return new URL(url).host || "the model gateway";
  } catch {
    return "the model gateway";
  }
}

function anySignal(run: AbortSignal | undefined, step: AbortSignal): AbortSignal {
  return AbortSignal.any([step, AbortSignal.timeout(TEST_TIMEOUT_MS), ...(run ? [run] : [])]);
}

function parseEnv(output: string): Record<string, string> {
  return Object.fromEntries(
    output.split("\n").flatMap((line) => {
      const [, name, value] = line.match(/^(\w+)=(.*)$/) ?? [];
      return name ? [[name, value!]] : [];
    }),
  );
}
