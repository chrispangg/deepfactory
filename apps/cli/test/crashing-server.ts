/**
 * Runs the real CLI, and kills its own process at one exact call to the state store.
 * `CRASH_AT` is `before|after <method> <regular expression for the call's arguments as JSON>`.
 */
import { PgStateStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { runCli } from "../src/cli.ts";

type Method = (...args: unknown[]) => Promise<unknown>;

const [, when, method, pattern] = /^(before|after) (\w+) (.*)$/.exec(process.env.CRASH_AT ?? "") ?? [];
if (method && pattern) {
  for (const Store of [SqliteStateStore, PgStateStore]) {
    const prototype = Store.prototype as unknown as Record<string, Method>;
    const original = prototype[method]!;
    prototype[method] = async function (...args) {
      if (!new RegExp(pattern).test(JSON.stringify(args))) return original.apply(this, args);
      if (when === "after") await original.apply(this, args);
      process.kill(process.pid, "SIGKILL");
      return new Promise(() => {});
    };
  }
}

process.exit(await runCli(process.argv.slice(2)));
