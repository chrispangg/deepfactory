import type { SecretRedactor } from "./auth-guardrails.ts";

export interface PatchFile {
  path: string;
  change: "added" | "modified" | "deleted";
  insertions: number;
  deletions: number;
  binary: boolean;
  /** This file's part of the patch. */
  patch: Buffer;
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** Undoes the quoting git puts around paths with special characters. */
function unquotePath(quoted: string): string {
  if (!quoted.startsWith('"')) return Buffer.from(quoted, "latin1").toString("utf8");
  const bytes: number[] = [];
  for (const [, octal, escaped, plain] of quoted
    .slice(1, -1)
    .matchAll(/\\([0-7]{3})|\\(.)|([^\\])/gs)) {
    if (octal) bytes.push(Number.parseInt(octal, 8));
    else if (escaped) bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0));
    else bytes.push(plain!.charCodeAt(0));
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Splits a patch made with `--no-renames`, so both paths in each header are the same. A file that
 * became a link, or the other way around, is in the patch twice and in the result once.
 */
export function splitPatch(patch: Uint8Array): PatchFile[] {
  // One character per byte, so contents that aren't UTF-8 survive. Git starts every line of file
  // contents with a marker or encodes it, so only a real header can match here.
  const text = Buffer.from(patch).toString("latin1");
  const parts = text
    .split(/(?<=\n)(?=diff --git )/)
    .filter((part) => part.startsWith("diff --git "))
    .map((part): PatchFile => {
      const header = part.slice("diff --git ".length, part.indexOf("\n"));
      const path = unquotePath(header.slice(0, (header.length - 1) / 2)).replace(/^a\//, "");
      const hunksAt = part.search(/(?<=\n)@@ /);
      const info = hunksAt === -1 ? part : part.slice(0, hunksAt);
      const hunks = hunksAt === -1 ? [] : part.slice(hunksAt).split("\n");
      return {
        path,
        change: /^new file mode /m.test(info)
          ? "added"
          : /^deleted file mode /m.test(info)
            ? "deleted"
            : "modified",
        insertions: hunks.filter((line) => line.startsWith("+")).length,
        deletions: hunks.filter((line) => line.startsWith("-")).length,
        binary: /^GIT binary patch$/m.test(info),
        patch: Buffer.from(part, "latin1"),
      };
    });

  const files: PatchFile[] = [];
  for (const part of parts) {
    const last = files.at(-1);
    if (last?.path !== part.path) {
      files.push(part);
      continue;
    }
    files[files.length - 1] = {
      path: part.path,
      change: "modified",
      insertions: last.insertions + part.insertions,
      deletions: last.deletions + part.deletions,
      binary: last.binary || part.binary,
      patch: Buffer.concat([last.patch, part.patch]),
    };
  }
  return files;
}

/** Whether it moves a submodule to another commit. Its files aren't in the patch. */
export function isSubmoduleChange({ patch }: PatchFile): boolean {
  return /^(new file mode|deleted file mode|index \S+) 160000$/m.test(patch.toString("latin1"));
}

/** Paths in a patch whose new contents hold one of the run's secrets. */
export async function findSecretFiles(params: {
  patch: Uint8Array;
  redactor: SecretRedactor;
  readFiles: (paths: string[]) => Promise<Record<string, Uint8Array>>;
}): Promise<string[]> {
  const { redactor } = params;
  if (!redactor.hasSecrets) return [];

  const files = splitPatch(params.patch).filter((f) => f.change !== "deleted");
  const found = files
    .filter((f) => !f.binary)
    .filter((f) => {
      const contents = f.patch
        .toString("latin1")
        .split("\n")
        .filter((line) => /^[+ ]/.test(line))
        .map((line) => line.slice(1));
      return redactor.hasSecretIn(Buffer.from(contents.join("\n"), "latin1"));
    })
    .map((f) => f.path);

  // A binary patch is compressed, so look in the file itself.
  const binaries = files.filter((f) => f.binary).map((f) => f.path);
  if (binaries.length > 0) {
    for (const [path, bytes] of Object.entries(await params.readFiles(binaries))) {
      if (redactor.hasSecretIn(bytes)) found.push(path);
    }
  }
  return found;
}
