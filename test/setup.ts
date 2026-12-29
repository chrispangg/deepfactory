/**
 * Runs before the `bun test` files and the browser tests' servers.
 *
 * Signing a commit can call a slow or interactive signer, so tests turn it off for git and for
 * every process they start, whatever the machine's own git config says.
 */
// Provider keys a developer exports must never reach the tests: credential resolution reads this
// process's environment, and tests that expect the no-key path say so. Pin them empty like
// apps/web/playwright.config.ts does for its test servers.
for (const name of ["OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"]) {
  process.env[name] = "";
}

const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
process.env[`GIT_CONFIG_KEY_${index}`] = "commit.gpgsign";
process.env[`GIT_CONFIG_VALUE_${index}`] = "false";
process.env.GIT_CONFIG_COUNT = String(index + 1);

// Tests that need PostgreSQL or Docker are skipped without these, so a machine set up under either name runs them.
const otherPrefix = { SPECFOUNDRY_TEST_: "DEEPFACTORY_TEST_", DEEPFACTORY_TEST_: "SPECFOUNDRY_TEST_" }; // old name
for (const [name, value] of Object.entries(process.env)) {
  for (const [prefix, other] of Object.entries(otherPrefix)) {
    if (name.startsWith(prefix)) process.env[name.replace(prefix, other)] ??= value;
  }
}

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
