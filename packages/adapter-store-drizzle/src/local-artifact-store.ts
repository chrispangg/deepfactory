import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { ArtifactRef, ArtifactStore } from "@deepagentsdk/factory-protocol";

export class LocalFsArtifactStore implements ArtifactStore {
  readonly id = "local-fs";
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveKeyPath(key: string): string {
    const cleanKey = key.replace(/^\/+/, "");
    const abs = resolve(this.rootDir, cleanKey);
    const rel = relative(this.rootDir, abs);
    if (rel.startsWith("..") || rel.includes("..")) {
      throw new Error(`Invalid artifact key '${key}': escapes artifact root.`);
    }
    return abs;
  }

  async put(
    key: string,
    data: Uint8Array,
    meta?: Record<string, string>,
  ): Promise<ArtifactRef> {
    const abs = this.resolveKeyPath(key);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, data);
    const etag = createHash("sha256").update(data).digest("hex").slice(0, 16);
    return {
      key,
      sizeBytes: data.byteLength,
      ...(meta?.contentType ? { contentType: meta.contentType } : {}),
      etag,
    };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const abs = this.resolveKeyPath(key);
    if (!existsSync(abs)) return null;
    return new Uint8Array(readFileSync(abs));
  }

  async exists(key: string): Promise<boolean> {
    return existsSync(this.resolveKeyPath(key));
  }

  async delete(key: string): Promise<void> {
    const abs = this.resolveKeyPath(key);
    rmSync(abs, { force: true });
  }
}
