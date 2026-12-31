import { buildChat, type Chat } from "@deepagentsdk/factory-web/chat/build-chat";
import { type ChatSource, eventKey, loadChat, runsOf, type StepCache, withLiveEvents } from "@deepagentsdk/factory-web/chat/chat-source";
import {
  getStreamPath,
  readStreamMessage,
  RELOAD_DELAY_MS,
  type StreamMessage,
  type StreamType,
} from "@deepagentsdk/factory-web/chat/live-chat";
import { mayHaveStalled, type RequestItem } from "@deepagentsdk/factory-web/requests";
import type { BlueprintGraphPayload, EventRecord, GateRecord } from "@deepagentsdk/factory-web/api";
import { describeHowToAnswer, getOpenGates } from "./approvals.ts";
import { canAsk } from "./ask.ts";
import { createChatPrinter, toChatLines } from "./chat-lines.ts";
import type { CliIo } from "./cli.ts";
import { CliError, exitCodeFor, type ExitMode, type FailureKind } from "./cli-error.ts";
import { COMMAND } from "./names.ts";
import { type ServerApi, UnavailableError } from "./server-api.ts";
import { cleanText } from "./servers.ts";

/** The server sends something at least every 15 seconds. */
const SILENCE_MS = 45_000;
const CHECK_MS = 30_000;
const FIRST_CHECK_MS = 5_000;
const LONGEST_RETRY_MS = 5_000;
const GIVE_UP_MS = 10 * 60_000;

interface FollowOptions {
  /** The flag that makes another command use the same server. */
  sameServer: string;
  /** Include the run kind in the JSON outcome (runs follow). */
  includeKind?: boolean;
  isJson: boolean;
  /** Keep watching while someone else has to approve, also without a terminal. */
  waits: boolean;
  /** The first message was only just typed. */
  skipsPrompt?: boolean;
  /** Exit code mapping mode. */
  exitMode?: ExitMode;
}

/** What scripts get. */
export interface Outcome {
  id: string;
  url: string;
  kind?: "agent" | "blueprint";
  state: RequestItem["state"];
  title?: string;
  pr?: string;
  error?: string;
  /** The approval that has been open the longest. */
  question?: string;
  approvals?: Array<{ stage: string; question: string }>;
}

export function toOutcome(api: ServerApi, { id, state, title, pr, errorMessage, gate }: RequestItem): Outcome {
  return {
    id,
    url: api.getChatUrl(id),
    state,
    title,
    ...(pr ? { pr: pr.url } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
    ...(gate ? { question: gate.prompt } : {}),
  };
}

function describeEnd({ request, repoSpec }: Chat, url: string, hasShownError: (message: string) => boolean): string {
  const { state, pr, filesChanged, errorMessage } = request;
  if (state === "stopped") return "Stopped.";
  if (state === "failed") {
    return errorMessage && !hasShownError(errorMessage) ? `Failed: ${cleanText(errorMessage)}` : "Failed.";
  }
  if (pr) return `Done. ${cleanText(pr.url)}`;
  if (filesChanged > 0) return `Done. ${filesChanged} ${filesChanged === 1 ? "file" : "files"} changed: ${url}`;
  return repoSpec?.autoCreatePr ? "Done. Nothing changed, so no pull request was opened." : "Done.";
}

/** Reads the blocks of an event stream as they come. Every read that isn't finished is kept for the next call. */
function createStreamReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending: ReturnType<typeof reader.read> | undefined;
  let rest = "";
  return {
    /** What arrived within `ms`, or undefined if nothing did. Only a heartbeat gives an empty list. */
    async read(ms: number): Promise<Array<{ type: StreamType; message: StreamMessage }> | undefined> {
      pending ??= reader.read();
      let timer: Timer | undefined;
      const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))));
      let chunk: Awaited<typeof pending> | undefined;
      try {
        chunk = await Promise.race([pending, timeout]);
      } catch {
        throw new UnavailableError("The connection was lost.");
      } finally {
        clearTimeout(timer);
      }
      if (!chunk) return undefined;
      pending = undefined;
      if (chunk.done) throw new UnavailableError("The server closed the connection.");

      const blocks = (rest + decoder.decode(chunk.value, { stream: true })).split("\n\n");
      rest = blocks.pop()!;
      return blocks.flatMap((block) => {
        const type = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        return type && data ? [{ type: type as StreamType, message: JSON.parse(data) as StreamMessage }] : [];
      });
    },
  };
}

/** Prints the work as it happens, until it ends or needs someone. Gives the exit code. */
export async function follow(io: CliIo, api: ServerApi, id: string, options: FollowOptions): Promise<number> {
  const again = `${COMMAND} follow ${id}${options.sameServer}`;
  const note = (text: string) => io.stderr(`${text}\n`);
  // As the first process in a container, it would ignore both signals without a handler.
  const stopWatching = (_signal: NodeJS.Signals, code: number) => {
    note(`\nStopped watching. The work carries on. Watch again: ${again}`);
    process.exit(128 + code);
  };
  process.once("SIGINT", stopWatching).once("SIGTERM", stopWatching);
  const printer = createChatPrinter(options.isJson ? () => {} : io.stdout);
  if (options.skipsPrompt) printer.skip(id);

  const { blueprintGraph: graph } = await api
    .request<{ blueprintGraph?: BlueprintGraphPayload }>("/api/factory")
    // It only has the stages' display names.
    .catch(() => ({ blueprintGraph: undefined }));
  const cache: StepCache = new Map();
  let source: ChatSource | undefined;
  let live: EventRecord[] = [];
  const noted = new Set<string>();
  const noteOnce = (key: string, text: string) => {
    if (!noted.has(key)) note(text);
    noted.add(key);
  };

  const finish = (chat: Chat, kind: FailureKind | "success", legacyCode: number, text: string) => {
    const approvals = getOpenGates(chat).map(({ stageName, prompt }) => ({ stage: stageName, question: prompt }));
    const outcome: Outcome = {
      ...toOutcome(api, chat.request),
      ...(options.includeKind && source ? { kind: source.kind === "task" ? "blueprint" : "agent" } : {}),
      ...(approvals.length > 0 ? { approvals } : {}),
    };
    if (options.isJson) io.stdout(`${JSON.stringify(outcome, null, 2)}\n`);
    else io.stdout(`\n${text}\n`);
    return kind === "success" ? 0 : exitCodeFor(kind, legacyCode, options.exitMode ?? "legacy");
  };

  /** Prints what's new. Gives an exit code when there's nothing more to wait for. */
  function show(): number | undefined {
    const chat = buildChat(withLiveEvents(source!, live), graph);
    const { state, lastSeenAt } = chat.request;
    const url = api.getChatUrl(chat.id);
    printer.show(toChatLines(chat));

    if (state === "approval") {
      const open = getOpenGates(chat);
      const describe = (gates: GateRecord[]) => `${describeHowToAnswer(chat, gates, options.sameServer)}\n${open.length > 1 ? "\n" : "  "}${url}`;
      if (!canAsk() && !options.waits) {
        const what = open.length > 1 ? `${open.length} approvals. Answer each with one of its commands` : "an approval. Answer with one of these";
        return finish(chat, "approval_required", 3, `Waiting for ${what}:\n${describe(open)}`);
      }
      const unseen = open.filter((gate) => !noted.has(gate.id));
      for (const gate of unseen) noted.add(gate.id);
      if (unseen.length > 0) note(`\nAnswer in another terminal or in the browser:\n${describe(unseen)}`);
    } else if (state === "stalled") {
      noteOnce(`stalled:${lastSeenAt}`, "\nThe agent has stopped responding. Still watching, in case the server picks it up again.");
    } else if (state === "failed" || state === "stopped") {
      return finish(chat, "work_failed", 1, describeEnd(chat, url, printer.hasShownError));
    } else if (state === "done" || state === "pr") {
      return finish(chat, "success", 0, describeEnd(chat, url, printer.hasShownError));
    }
    return undefined;
  }

  async function reload(): Promise<number | undefined> {
    source = await loadChat(api, id, cache);
    live = [];
    return show();
  }

  async function watch(onConnected: () => void): Promise<number> {
    if (!source) {
      const exitCode = await reload();
      if (exitCode !== undefined) return exitCode;
    }
    const hangUp = new AbortController();
    try {
      const stream = createStreamReader(await api.openStream(getStreamPath(source!), hangUp.signal));
      let reloadAt = Number.POSITIVE_INFINITY;
      let checkAt = Date.now() + FIRST_CHECK_MS;
      let silentAt = Date.now() + SILENCE_MS;
      for (;;) {
        const messages = await stream.read(Math.min(reloadAt, checkAt, silentAt) - Date.now());
        const now = Date.now();
        if (messages) silentAt = now + SILENCE_MS;
        else if (now >= silentAt) throw new UnavailableError("The server went quiet.");

        let hasNews = false;
        for (const { type, message } of messages ?? []) {
          if (type === "connected") onConnected();
          const change = readStreamMessage(source!, type, message);
          if (change?.kind === "add") {
            const key = eventKey(change.record);
            if (live.some((record) => eventKey(record) === key)) continue;
            live.push(change.record);
            hasNews = true;
          } else if (change) {
            reloadAt = Math.min(reloadAt, now + RELOAD_DELAY_MS);
          }
        }
        if (now >= checkAt) {
          checkAt = now + CHECK_MS;
          if (buildChat(source!, graph).request.state === "queued") {
            noteOnce("queued", "Waiting for the server to start it.");
          }
          if (runsOf(source!).some(mayHaveStalled)) reloadAt = now;
        }

        let exitCode: number | undefined;
        if (now >= reloadAt) {
          reloadAt = Number.POSITIVE_INFINITY;
          exitCode = await reload();
        } else if (hasNews) {
          exitCode = show();
        }
        if (exitCode !== undefined) return exitCode;
      }
    } finally {
      hangUp.abort();
    }
  }

  try {
    let lostAt: number | undefined;
    let retryMs = 500;
    for (;;) {
      try {
        return await watch(() => {
          if (lostAt !== undefined) note("Connected again.");
          lostAt = undefined;
          retryMs = 500;
        });
      } catch (err) {
        if (!(err instanceof UnavailableError) || !source) throw err;
        if (lostAt === undefined) note("\nLost the connection. Trying again…");
        lostAt ??= Date.now();
        if (Date.now() - lostAt > GIVE_UP_MS) {
          throw new CliError(
            `${err.message} The work may still be going on. Watch again: ${again}`,
            2,
            err.kind,
          );
        }
        await Bun.sleep(retryMs);
        retryMs = Math.min(retryMs * 2, LONGEST_RETRY_MS);
      }
    }
  } finally {
    process.off("SIGINT", stopWatching).off("SIGTERM", stopWatching);
  }
}
