import type { RunRecord, BlueprintRunListItem } from "@deepagentsdk/factory-web/api";
import { buildRequests, formatAge, groupRequests, type RequestItem, RUN_LIST_LIMIT } from "@deepagentsdk/factory-web/requests";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import { follow, toOutcome } from "./follow.ts";
import { COMMAND } from "./names.ts";
import type { ChosenServer } from "./remotes.ts";
import { readRepoAddress } from "./repo.ts";
import { RefusedError, type ServerApi } from "./server-api.ts";
import { cleanText } from "./servers.ts";

/** What every command that works on a server gets. */
export interface Context {
  io: CliIo;
  api: ServerApi;
  server: ChosenServer;
  flags: Record<string, string | boolean>;
  exitMode: ExitMode;
}

/** Newest first within each group, and what needs someone comes first. */
async function loadRequests(api: ServerApi, address?: string): Promise<{ active: RequestItem[]; ended: RequestItem[] }> {
  if (address) await api.requireFeatures("repo-filter");
  const query = new URLSearchParams({ limit: String(RUN_LIST_LIMIT), ...(address ? { repo: address } : {}) });
  const [{ tasks }, { runs }] = await Promise.all([
    api.request<{ tasks: BlueprintRunListItem[] }>(`/api/tasks?${query}`),
    api.request<{ runs: RunRecord[] }>(`/api/v1/runs?${query}`),
  ]);
  const requests = buildRequests({ runs, tasks, openGates: [], loadedAt: Date.now() });
  const { needsYou, working, done } = groupRequests(requests, () => true);
  return { active: [...needsYou, ...working], ended: done };
}

const STATE_LABELS: Record<RequestItem["state"], string> = {
  approval: "needs approval",
  stalled: "not responding",
  failed: "failed",
  pr: "pull request",
  working: "working",
  stopping: "stopping",
  queued: "waiting",
  stopped: "stopped",
  done: "done",
};

function formatRequests(requests: RequestItem[]): string {
  const now = Date.now();
  const rows = requests.map((r) => [r.id, STATE_LABELS[r.state], formatAge(r.since, now), cleanText(r.title)]);
  const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column]!.length)));
  const columns = process.stdout.columns || Number.POSITIVE_INFINITY;
  return rows
    .map((row) => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").slice(0, columns).trimEnd())
    .map((line) => `${line}\n`)
    .join("");
}

export async function list({ io, api, flags }: Context): Promise<number> {
  const limit = Number(flags.limit ?? 20);
  if (!Number.isInteger(limit) || limit < 1) throw new CliError("--limit needs a whole number above 0.", 2, "bad_input");
  const repo = flags.all ? undefined : readRepoAddress();
  const { active, ended } = await loadRequests(api, repo?.address);
  const requests = [...active, ...ended].slice(0, limit);
  if (flags.json) {
    const listed = requests.map((request) => ({ ...toOutcome(api, request), since: request.since }));
    io.stdout(`${JSON.stringify({ requests: listed }, null, 2)}\n`);
  } else if (requests.length > 0) {
    io.stdout(formatRequests(requests));
  } else {
    io.stdout(repo ? `Nothing for ${repo.label} on ${api.name} yet. --all shows every repo.\n` : `Nothing on ${api.name} yet.\n`);
  }
  return 0;
}

export const isWorkId = (text: string) => /^(task|run)-[\w-]+$/.test(text);

/**
 * The work someone named, or the only one going on for this repo. Never guesses between several.
 * With `isAnswer`, only work that waits for an approval counts.
 */
export async function findWork(
  { api, server }: Context,
  command: string,
  id: string | undefined,
  { isAnswer = false } = {},
): Promise<string> {
  if (id) {
    if (!isWorkId(id)) {
      throw new CliError(`'${cleanText(id)}' isn't an id. '${COMMAND} list' shows them.`, 2, "bad_input", {
        nextCommand: `${COMMAND} list`,
      });
    }
    return id;
  }
  const repo = readRepoAddress();
  const { active } = await loadRequests(api, repo.address);
  const found = isAnswer ? active.filter(({ state }) => state === "approval") : active;
  if (found.length === 1) return found[0]!.id;
  const what = isAnswer ? "waiting for an approval" : "going on";
  if (found.length === 0) {
    throw new CliError(
      `Nothing is ${what} for ${repo.label} on ${api.name}. '${COMMAND} list' shows ${isAnswer ? "everything" : "what's finished"}.`,
      2,
      "not_found",
      { nextCommand: `${COMMAND} list` },
    );
  }
  throw new CliError(
    `${found.length} are ${what} for ${repo.label}. Say which: ${COMMAND} ${command} <id>${server.sameServer}\n${formatRequests(found).trimEnd()}`,
    2,
    "bad_input",
  );
}

/** Says so when what someone named isn't on the server. */
export async function orNotFound<T>({ api }: Context, id: string, loading: Promise<T>): Promise<T> {
  try {
    return await loading;
  } catch (err) {
    if (err instanceof RefusedError && err.status === 404) {
      throw new CliError(`There's no ${id} on ${api.name}.`, 2, "not_found", {
        nextCommand: `${COMMAND} list`,
      });
    }
    throw err;
  }
}

export function watch({ io, api, server, flags, exitMode }: Context, id: string, { skipsPrompt = false } = {}): Promise<number> {
  return follow(io, api, id, {
    sameServer: server.sameServer,
    isJson: Boolean(flags.json),
    waits: Boolean(flags.wait),
    skipsPrompt,
    exitMode,
  });
}
