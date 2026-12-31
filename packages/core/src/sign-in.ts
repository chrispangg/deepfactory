import type {
  ControlPlaneAuthConfig,
  ResolvedControlPlaneAuthConfig,
} from "./auth-guardrails.ts";
import { readAuthChoice, resolveControlPlaneAuthConfig } from "./auth-guardrails.ts";

export interface SignIn {
  auth: ResolvedControlPlaneAuthConfig;
  /** Other machines can reach an explicitly open server, and nobody chose that. */
  notSetUp?: boolean;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

/**
 * Decides whether the Control Plane requires sign-in on this start. New installs require an
 * account: the first person to sign in (email/password or OAuth) becomes the instance admin,
 * then only invited users can sign up. `DEEPFACTORY_AUTH_ENABLED=false` explicitly opts out.
 */
export async function setUpSignIn(options: {
  config?: ControlPlaneAuthConfig;
  host: string;
  stateStore?: unknown;
  env?: Record<string, string | undefined>;
}): Promise<SignIn> {
  const { config, host, env = process.env } = options;
  const choice = readAuthChoice(config, env);
  const enabled = choice ?? true;
  const auth = resolveControlPlaneAuthConfig(
    { ...config, enabled },
    env,
  );
  if (!enabled && choice === undefined && !isLoopback(host)) {
    return { auth, notSetUp: true };
  }
  return { auth };
}
