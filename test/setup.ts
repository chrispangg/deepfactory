/**
 * Runs before the `bun test` files and the browser tests' servers.
 *
 * Signing a commit can call a slow or interactive signer, so tests turn it off for git and for
 * every process they start, whatever the machine's own git config says.
 */
import { setDefaultTimeout } from "bun:test";

// Integration tests spawn CLI/server subprocesses and can run past Bun's 5s default under CI load.
setDefaultTimeout(20_000);

// Keep ambient coding-agent markers from adding the coordinator setup hint to existing CLI tests.
// The agent CLI tests unsets this explicitly where they exercise the hint.
process.env.DEEPFACTORY_NO_SETUP_HINT ??= "1";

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
