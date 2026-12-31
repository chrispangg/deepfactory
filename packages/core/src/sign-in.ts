import { randomBytes } from "node:crypto";
import type { StateStore } from "@deepagentsdk/factory-protocol";
import {
  type ControlPlaneAuthConfig,
  readAuthChoice,
  resolveControlPlaneAuthConfig,
  type ResolvedControlPlaneAuthConfig,
} from "./auth-guardrails.ts";

const ADMIN_KEY_SETTING = "admin-key";

export interface SignIn {
  auth: ResolvedControlPlaneAuthConfig;
  /** The admin key this start made. Later starts use the same one without showing it. */
  newKey?: string;
  usesSavedKey?: boolean;
  /** Other machines can reach the server and use it without signing in, and nobody chose that. */
  notSetUp?: boolean;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

/**
 * Decides who has to sign in when the server starts. Without any keys, a server that other machines
 * can reach uses one it made. One that was in use before DeepFactory made keys stays open, so that
 * an upgrade locks nobody out.
 */
export async function setUpSignIn(options: {
  config?: ControlPlaneAuthConfig;
  host: string;
  stateStore: StateStore;
  env?: Record<string, string | undefined>;
}): Promise<SignIn> {
  const { config, host, stateStore, env = process.env } = options;
  const auth = resolveControlPlaneAuthConfig(config, env);
  const choice = readAuthChoice(config, env);
  const hasKeys = auth.apiKeys.length > 0;
  const staysOff = choice === false || (choice === undefined && isLoopback(host));

  let key = await readAdminKey(stateStore);
  if (!key && !hasKeys && choice !== true && (await isInUse(stateStore))) {
    return staysOff ? { auth } : { auth, notSetUp: true };
  }

  // Saved even when it isn't needed yet, so that the server doesn't open up if it later listens for
  // other machines or loses its own keys. Another server on the same database may be starting too,
  // and both have to use the same key.
  const made = `sf_key_${randomBytes(24).toString("base64url")}`;
  key ??= await stateStore.saveSettingOnce(ADMIN_KEY_SETTING, made);
  if (hasKeys || staysOff) return { auth };
  return {
    auth: resolveControlPlaneAuthConfig(
      { ...config, enabled: true, apiKeys: [{ user: "admin", role: "admin", key }] },
      env,
    ),
    ...(key === made ? { newKey: key } : { usesSavedKey: true }),
  };
}

export function readAdminKey(stateStore: StateStore): Promise<string | null> {
  return stateStore.getSetting(ADMIN_KEY_SETTING);
}

async function isInUse(stateStore: StateStore): Promise<boolean> {
  const [tasks, runs] = await Promise.all([stateStore.listBlueprintRuns(1), stateStore.listRuns({ limit: 1 })]);
  return tasks.length > 0 || runs.length > 0;
}
