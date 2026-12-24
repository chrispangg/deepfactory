/**
 * Runs before the `bun test` files and the browser tests' servers.
 *
 * Signing a commit can call a slow or interactive signer, so tests turn it off for git and for
 * every process they start, whatever the machine's own git config says.
 */
const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
process.env[`GIT_CONFIG_KEY_${index}`] = "commit.gpgsign";
process.env[`GIT_CONFIG_VALUE_${index}`] = "false";
process.env.GIT_CONFIG_COUNT = String(index + 1);

// Without `env`, Bun starts a process with the variables it had at launch, not the ones set above.
if (typeof Bun !== "undefined") {
  for (const name of ["spawn", "spawnSync"] as const) {
    const start = Bun[name] as (...args: unknown[]) => unknown;
    const startWithEnv = (first: object, options?: object) =>
      Array.isArray(first)
        ? start(first, { env: process.env, ...options })
        : start({ env: process.env, ...first });
    Object.assign(Bun, { [name]: startWithEnv });
  }
}

export {};
