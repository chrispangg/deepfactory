/**
 * Compiles one folder from a repo and prints the result as JSON. `RepoFactoryReader` runs this file
 * as its own process, without the server's variables and with a time limit, because a hostile
 * factory can throw, loop or use up memory.
 */
import { compileFactory } from "@deepagentsdk/factory-spec";

/**
 * A key named `__proto__` replaces an object's prototype instead of adding an entry, so what it
 * holds is missing from every list but still found by name. JSON would hide it completely.
 */
function hasHiddenEntries(root: unknown): boolean {
  const seen = new Set<object>();
  const queue: unknown[] = [root];
  while (queue.length > 0) {
    const value = queue.pop();
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    const expected = Array.isArray(value) ? Array.prototype : Object.prototype;
    if (Object.getPrototypeOf(value) !== expected || Object.hasOwn(value, "__proto__")) return true;
    for (const item of Object.values(value)) queue.push(item);
  }
  return false;
}

const result = compileFactory(process.argv.at(-1)!);
const problems = result.diagnostics
  .filter(({ severity }) => severity === "error")
  .slice(0, 50)
  .map(({ file, line, message }) => `${file}${line ? `:${line}` : ""}: ${message.slice(0, 300)}`);

await Bun.write(
  Bun.stdout,
  JSON.stringify(
    !result.ok
      ? { problems }
      : hasHiddenEntries(result.factory)
        ? { problems: ['The name "__proto__" isn\'t allowed.'] }
        : { factory: result.factory },
  ),
);
