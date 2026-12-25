import { text } from "node:stream/consumers";
import { identifyRepo } from "@deepagentsdk/factory-core";
import type { CliIo } from "./cli.ts";
import { COMMAND } from "./names.ts";
import {
  createCodeForges,
  createRepoSecretStore,
  createSecretProvider,
  resolveEffectiveRuntimeProfile,
} from "./runtime.ts";

export interface ManageRepoSecretsOptions {
  action?: string;
  /** `owner/name`. */
  repo?: string;
  name?: string;
  forge: string;
  serverDir: string;
  runtimePath?: string;
  isJson: boolean;
  env?: Record<string, string | undefined>;
}

const USAGE = `Usage: ${COMMAND} secrets <set|list|remove> <owner/name> [NAME]\n`;

/** Splits `owner/name`. Some code hosts have owners with more than one part. */
export function parseRepoName(repo: string): { owner: string; name: string } | null {
  const slash = repo.lastIndexOf("/");
  if (slash < 1 || slash === repo.length - 1 || repo.includes(":")) return null;
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) };
}

/** `deepfactory secrets`: decides which secrets a repo's own factory can use. */
export async function manageRepoSecrets(io: CliIo, options: ManageRepoSecretsOptions): Promise<number> {
  const { action, name } = options;
  const env = options.env ?? process.env;
  const fail = (message: string): number => {
    io.stderr(message.endsWith("\n") ? message : `${message}\n`);
    return 1;
  };
  if (!["set", "list", "remove"].includes(action ?? "") || !options.repo) return fail(USAGE);
  if (action !== "list" && !name) return fail(USAGE);
  const parsed = parseRepoName(options.repo);
  if (!parsed) return fail("The repo must be given as owner/name.");

  try {
    const profile = resolveEffectiveRuntimeProfile({
      factoryDir: options.serverDir,
      env,
      ...(options.runtimePath ? { runtimePath: options.runtimePath } : {}),
    });
    const forges = createCodeForges(createSecretProvider(profile, options.serverDir, env), env);
    const forge = Object.hasOwn(forges, options.forge) ? forges[options.forge] : undefined;
    if (!forge) return fail(`--forge must be one of: ${Object.keys(forges).join(", ")}.`);
    const secrets = createRepoSecretStore(profile, options.serverDir);
    const repo = identifyRepo({ codeForge: forge.forge, ...parsed }, forges)!;

    if (action === "set") {
      const value = await (io.readSecret ?? readSecret)(`Value of ${name}: `);
      secrets.set(repo, name!, value.replace(/\r?\n$/, ""));
    } else if (action === "remove" && !secrets.remove(repo, name!)) {
      return fail(`${options.repo} doesn't have a secret called ${name}.`);
    }

    const names = secrets.list(repo);
    if (options.isJson) {
      io.stdout(`${JSON.stringify({ repo, secrets: names }, null, 2)}\n`);
    } else if (names.length === 0) {
      io.stdout(`${options.repo} has no secrets.\n`);
    } else {
      io.stdout(`The factory in ${options.repo} can use: ${names.join(", ")}\n`);
    }
    return 0;
  } catch (error) {
    return fail((error as Error).message);
  }
}

/** Reads from a pipe, or asks without showing what is typed. */
export async function readSecret(question: string): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) return text(stdin);

  stderr.write(question);
  stdin.setRawMode(true);
  try {
    let value = "";
    for await (const chunk of stdin) {
      for (const char of String(chunk)) {
        if (char === "\r" || char === "\n" || char === "\u0004") return value;
        if (char === "\u0003") throw new Error("Stopped. Nothing was saved.");
        value = char === "\u007f" || char === "\b" ? value.slice(0, -1) : value + char;
      }
    }
    return value;
  } finally {
    stdin.setRawMode(false);
    stderr.write("\n");
  }
}
