import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  buildRepoFactoryLimits,
  REPO_FACTORY_FOLDER,
  RepoFactoryReader,
  RepoFactoryReadError,
} from "@specfoundry/core";
import { compileFactory } from "@specfoundry/spec";
import type { CliIo } from "./cli.ts";
import {
  createCodeForges,
  createHarnessesFromConfig,
  createSecretProvider,
  resolveEffectiveRuntimeProfile,
} from "./runtime.ts";

export interface CheckRepoOptions {
  /** The server's own factory folder. Its images and hosts are allowed for repos too. */
  serverDir: string;
  /** `owner/name`. */
  repo: string;
  forge: string;
  branch?: string;
  runtimePath?: string;
  isJson: boolean;
  env?: Record<string, string | undefined>;
}

/** `specfoundry validate --repo`: reads a repo's factory and checks it, without running anything. */
export async function checkRepoFactory(io: CliIo, options: CheckRepoOptions): Promise<number> {
  const env = options.env ?? process.env;
  const fail = (message: string): number => {
    if (options.isJson) io.stdout(`${JSON.stringify({ ok: false, problems: [message] }, null, 2)}\n`);
    else io.stderr(`${message}\n`);
    return 1;
  };

  const slash = options.repo.lastIndexOf("/");
  if (slash < 1 || slash === options.repo.length - 1 || options.repo.includes(":")) {
    return fail("--repo needs a repo as owner/name.");
  }
  const owner = options.repo.slice(0, slash);
  const name = options.repo.slice(slash + 1);

  const profile = resolveEffectiveRuntimeProfile({
    factoryDir: options.serverDir,
    env,
    ...(options.runtimePath ? { runtimePath: options.runtimePath } : {}),
  });
  const forges = createCodeForges(createSecretProvider(profile, options.serverDir, env), env);
  const forge = Object.hasOwn(forges, options.forge) ? forges[options.forge] : undefined;
  if (!forge) return fail(`--forge must be one of: ${Object.keys(forges).join(", ")}.`);

  const server = existsSync(join(options.serverDir, "factory.yaml"))
    ? compileFactory(options.serverDir)
    : undefined;
  if (server && !server.ok) {
    return fail(`The server's own factory in ${options.serverDir} has mistakes. Fix it first.`);
  }

  try {
    const result = await new RepoFactoryReader().read({
      forge,
      owner,
      name,
      ...(options.branch ? { branch: options.branch } : {}),
      limits: buildRepoFactoryLimits({
        agents: Object.keys(createHarnessesFromConfig(profile)),
        cloneUrl: forge.getCloneUrl(owner, name),
        ...(server ? { serverFactory: server.factory } : {}),
      }),
    });
    const isOk = result.kind === "ok" || result.kind === "none";
    if (options.isJson) {
      const { factory, ...rest } = { factory: undefined, ...result };
      io.stdout(
        `${JSON.stringify({ ok: isOk, ...rest, ...(factory ? { factoryName: factory.name } : {}) }, null, 2)}\n`,
      );
      return isOk ? 0 : 1;
    }

    if (result.kind === "no-branch") {
      return fail(
        result.branch
          ? `${options.repo} has no branch called ${result.branch}.`
          : `${options.repo} is empty.`,
      );
    }
    const where = `${options.repo} (${result.branch}, ${result.commit.slice(0, 7)})`;
    if (result.kind === "none") {
      io.stdout(`${where} has no ${REPO_FACTORY_FOLDER}/factory.yaml.\n`);
    } else if (result.kind === "invalid") {
      io.stderr(`The factory in ${where} isn't allowed to run:\n`);
      for (const problem of result.problems) io.stderr(`  - ${problem}\n`);
    } else {
      const { workers, blueprint } = result.factory;
      io.stdout(
        `The factory in ${where} is within the limits: ${result.factory.name} ` +
          `(${Object.keys(workers).length} workers, ` +
          `${Object.keys(blueprint?.stageIndex ?? {}).length} stages)\n`,
      );
      for (const notice of result.notices) io.stdout(`  Note: ${notice}\n`);
    }
    return isOk ? 0 : 1;
  } catch (error) {
    if (error instanceof RepoFactoryReadError) return fail(error.message);
    throw error;
  }
}
