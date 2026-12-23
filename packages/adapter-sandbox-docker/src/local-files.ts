import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

// The agent controls what's in the sandbox directory and can put a link to any host file there, so
// these never follow one. O_NONBLOCK keeps a named pipe from hanging the read. Windows has neither.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;

/**
 * Lists the folders from `base` down to the one that holds `target`, or returns null if `target`
 * isn't inside `base`.
 */
function foldersDownTo(base: string, target: string): string[] | null {
  const rel = relative(base, target);
  const names = rel.split(sep);
  if (rel === "" || isAbsolute(rel) || names[0] === "..") return null;
  return names.map((_, depth) => join(base, ...names.slice(0, depth)));
}

/**
 * Reads the file at `target`, or every file below it if it's a folder. Keys are paths relative to
 * `target` with `/` separators, and "" for `target` itself. Leaves out links, whatever is behind
 * them, and anything that isn't a regular file.
 */
export function readFilesInside(base: string, target: string): Map<string, Uint8Array> {
  const found = new Map<string, Uint8Array>();
  const folders = foldersDownTo(base, target);
  if (!folders?.every((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())) {
    return found;
  }

  const visit = (path: string, key: string) => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name), key ? `${key}/${name}` : name);
    } else if (info?.isFile()) {
      const fd = openSync(path, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
      try {
        found.set(key, new Uint8Array(readFileSync(fd)));
      } finally {
        closeSync(fd);
      }
    }
  };
  visit(target, "");
  return found;
}

/** Writes a file inside `base`, replacing a link at `target`. Throws if a parent folder is a link. */
export function writeFileInside(base: string, target: string, content: Uint8Array | string): void {
  const folders = foldersDownTo(base, target);
  if (!folders) throw new Error(`Can't write '${target}': it's outside the sandbox.`);

  for (const path of folders) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) mkdirSync(path);
    else if (!info.isDirectory()) {
      throw new Error(`Can't write '${target}': '${path}' is a link or a file, not a folder.`);
    }
  }

  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isFile() && !existing.isDirectory()) rmSync(target);
  const fd = openSync(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW,
    0o666,
  );
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}
