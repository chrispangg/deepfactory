import { createHash } from "node:crypto";
import type { FactorySourceFile, StateStore } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import { collectFactorySourceFiles } from "./platform-api.ts";

/**
 * Saves the factory as it is now, and returns the id to find it by. The same content always gets the
 * same id, so it's only stored once. It holds the names of secrets, not their values.
 */
export async function saveFactoryVersion(
  stateStore: StateStore,
  factory: CompiledFactory,
  gitSha?: string,
  files?: FactorySourceFile[],
): Promise<string> {
  const sourceFiles =
    files && files.length > 0
      ? files
      : factory.rootDir
        ? collectFactorySourceFiles(factory.rootDir, factory)
        : [];
  const storedFiles = sourceFiles.length > 0 ? sourceFiles : undefined;
  const content = JSON.stringify(
    storedFiles ? [gitSha ?? null, factory, storedFiles] : [gitSha ?? null, factory],
  );
  const id = `snap-${createHash("sha256").update(content).digest("hex")}`;
  await stateStore.saveSnapshot({
    id,
    factoryName: factory.name,
    ...(gitSha ? { gitSha } : {}),
    compiledIr: factory,
    ...(storedFiles ? { files: storedFiles } : {}),
    createdAt: new Date().toISOString(),
  });
  return id;
}
