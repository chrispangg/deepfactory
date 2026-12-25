import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readGit } from "./git.ts";
import { SETTINGS_NAME } from "./names.ts";
import { parseServerAddress } from "./servers.ts";

export const SUGGESTIONS_FILE = `.${SETTINGS_NAME}/remotes.json`;
const MAX_BYTES = 64 * 1024;

/** The servers that a repo suggests. Whoever wrote the repo chose them, so nothing goes there before a yes. */
export interface Suggestions {
  addresses: Map<string, string>;
  defaultName?: string;
  /** Why the file can't be used. */
  problem?: string;
}

export const isRemoteName = (name: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readFile(path: string): unknown {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return undefined;
  // A link could point at a device that never ends, or at a private file.
  if (!file.isFile() || file.size > MAX_BYTES) throw new Error("It has to be a small, ordinary file.");
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("It isn't valid JSON.");
  }
}

export function readSuggestions(): Suggestions {
  const addresses = new Map<string, string>();
  const root = readGit("rev-parse", "--show-toplevel");
  if (!root) return { addresses };
  try {
    const content = readFile(join(root, SUGGESTIONS_FILE));
    if (content === undefined) return { addresses };
    if (!isRecord(content) || !isRecord(content.remotes)) throw new Error("It needs a list of 'remotes'.");
    for (const [name, address] of Object.entries(content.remotes)) {
      if (!isRemoteName(name)) throw new Error("A remote's name can have letters, numbers, '-' and '_'.");
      if (typeof address !== "string") throw new Error(`'${name}' needs an address.`);
      // Whether plain http is fine is asked when someone connects.
      addresses.set(name, parseServerAddress(address, { allowHttp: true }));
    }
    const only = addresses.size === 1 ? [...addresses.keys()][0] : undefined;
    const defaultName = content.default ?? only;
    if (typeof defaultName !== "string" || !addresses.has(defaultName)) {
      throw new Error("Its 'default' has to be one of its 'remotes'.");
    }
    return { addresses, defaultName };
  } catch (err) {
    return { addresses: new Map(), problem: `This repo's ${SUGGESTIONS_FILE} can't be used. ${(err as Error).message}` };
  }
}
