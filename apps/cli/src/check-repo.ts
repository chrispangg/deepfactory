import { existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_FACTORY_FOLDER } from "@deepagentsdk/factory-core";
import { compileFactory } from "@deepagentsdk/factory-spec";
import type { CliIo } from "./cli.ts";
import { parseRepoName } from "./repo-secrets.ts";
import {
  createCodeForges,
  createRepoFactories,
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

/** `deepfactory validate --repo`: reads a repo's factory and checks it, without running anything. */
export async function checkRepoFactory(io: CliIo, options: CheckRepoOptions): Promise<number> {
  const env = options.env ?? process.env;
  const fail = (message: string): number => {
    if (options.isJson) io.stdout(`${JSON.stringify({ ok: false, problems: [message] }, null, 2)}\n`);
    else io.stderr(`${message}\n`);
    return 1;
  };

  const parsed = parseRepoName(options.repo);
  if (!parsed) return fail("--repo needs a repo as owner/name.");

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

  const { repo: _repo, ...result } = await createRepoFactories(profile, options.serverDir, env, forges).read(
    { codeForge: forge.forge, ...parsed },
    server?.factory,
    { branch: options.branch },
  );
  if (result.kind === "unreadable") return fail(result.problems[0]!);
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
}
