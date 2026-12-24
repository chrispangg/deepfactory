import { createHash } from "node:crypto";
import type { StateStore } from "@specfoundry/protocol";
import type { CompiledFactory } from "@specfoundry/spec";

/**
 * Saves the factory as it is now, and returns the id to find it by. The same content always gets the
 * same id, so it's only stored once. It holds the names of secrets, not their values.
 */
export async function saveFactoryVersion(
  stateStore: StateStore,
  factory: CompiledFactory,
  gitSha?: string,
): Promise<string> {
  const content = JSON.stringify([gitSha ?? null, factory]);
  const id = `snap-${createHash("sha256").update(content).digest("hex")}`;
  await stateStore.saveSnapshot({
    id,
    factoryName: factory.name,
    ...(gitSha ? { gitSha } : {}),
    compiledIr: factory,
    createdAt: new Date().toISOString(),
  });
  return id;
}
