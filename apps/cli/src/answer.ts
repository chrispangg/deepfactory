import type { GateRecord, RunRecord, BlueprintRunRecord } from "@deepagentsdk/factory-web/api";
import { buildChat, type Chat, UNNAMED_REVIEWER } from "@deepagentsdk/factory-web/chat/build-chat";
import { loadChat } from "@deepagentsdk/factory-web/chat/chat-source";
import { describeHowToAnswer, getOpenGates } from "./approvals.ts";
import { describeAnswer, describeQuestion } from "./chat-lines.ts";
import { CliError } from "./cli-error.ts";
import { type Context, findWork, orNotFound } from "./find-work.ts";
import { COMMAND } from "./names.ts";
import { providedIdempotencyKey } from "./safety.ts";
import { RefusedError, UnavailableError } from "./server-api.ts";
import { cleanText } from "./servers.ts";

/** What the web chat would show about it now, so both follow the same rules. */
async function findChat(context: Context, command: string, id?: string, options?: { isAnswer: boolean }): Promise<Chat> {
  const found = await findWork(context, command, id, options);
  return buildChat(await orNotFound(context, found, loadChat(context.api, found, new Map())));
}

/** `result` is for scripts. */
function report({ io, api, server, flags }: Context, chat: Chat, result: string, text: string): number {
  if (flags.json) io.stdout(`${JSON.stringify({ id: chat.id, url: api.getChatUrl(chat.id), result }, null, 2)}\n`);
  else io.stdout(`${text}\n${result === "stopped" ? "" : `Watch it: ${COMMAND} follow ${chat.id}${server.sameServer}\n`}`);
  return 0;
}

/** Sends what must not get lost without a word when the connection drops. */
async function post<T>(context: Context, path: string, body: object, ifUnsure: string): Promise<T> {
  const { api, flags } = context;
  const idempotencyKey = providedIdempotencyKey(flags);
  try {
    return await api.request<T>(path, {
      body,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  } catch (err) {
    if (err instanceof UnavailableError) {
      throw new CliError(`${err.message}\n${ifUnsure}`, 2, err.kind);
    }
    throw err;
  }
}

const getStage = ({ flags }: Context) => (typeof flags.stage === "string" ? flags.stage : undefined);

type Answer = Parameters<typeof describeAnswer>[0];

const toAnswer = ({ responseAnswer = "", responseNote, answeredBy }: GateRecord): Answer => ({
  answer: responseAnswer,
  note: responseNote,
  by: answeredBy === UNNAMED_REVIEWER ? undefined : answeredBy,
});

async function answer(context: Context, command: string, reply: { answer: string; note?: string }, id?: string) {
  const { io, api, server, flags } = context;
  const stage = getStage(context);
  await api.requireFeatures("answer-in-background");
  const chat = await findChat(context, command, id, { isAnswer: true });
  /** The same answer from someone else, or from an earlier try whose reply got lost, is as good as this one. */
  const acceptOther = (other: Answer, problem: string) => {
    if (other.answer !== reply.answer || (reply.note && other.note !== reply.note)) {
      throw new CliError(`${problem} ${describeAnswer(other)}`, 2, "conflict");
    }
    return report(context, chat, reply.answer, `Already answered. ${describeAnswer(other)}`);
  };

  const open = getOpenGates(chat);
  const isWanted = (gate: GateRecord) => stage === undefined || gate.stageName === stage;
  const [gate, another] = open.filter(isWanted);
  if (another) {
    throw new CliError(
      `${open.length} approvals are open on ${chat.id}. Say which with --stage:\n${describeHowToAnswer(chat, open, server.sameServer)}`,
      2,
      "bad_input",
    );
  }
  if (!gate) {
    const what = stage === undefined ? chat.id : `'${cleanText(stage)}' on ${chat.id}`;
    const others = open.map(({ stageName }) => cleanText(stageName)).join(", ");
    const problem = `${what} isn't waiting for an approval.${others ? ` These are: ${others}.` : ""}`;
    const last = chat.gates
      .filter((asked) => asked.status === "answered" && isWanted(asked))
      .sort((a, b) => Date.parse(a.answeredAt ?? "") - Date.parse(b.answeredAt ?? ""))
      .at(-1);
    if (!last || chat.request.state === "stopped") throw new CliError(problem, 2, "bad_input");
    return acceptOther(toAnswer(last), `${problem} The last answer was:`);
  }
  // Someone who named no ID should still see what they answered.
  if (!flags.json) io.stdout(`${cleanText(chat.request.title)}\n${describeQuestion(gate.prompt)}\n\n`);
  try {
    const saved = await post<{ gate: GateRecord }>(
      context,
      `/api/gates/${encodeURIComponent(gate.id)}/respond?sync=false`,
      reply,
      // A second try could answer the next approval, which nobody has read yet.
      `Your answer may have arrived. Check before you answer again: ${COMMAND} follow ${chat.id}${server.sameServer}`,
    );
    return report(context, chat, reply.answer, describeAnswer(toAnswer(saved.gate)));
  } catch (err) {
    const other = err instanceof RefusedError ? (err.reply.gate as GateRecord | undefined) : undefined;
    if (!other?.responseAnswer) throw err;
    return acceptOther(toAnswer(other), "Someone answered first, so your answer wasn't used.");
  }
}

export function approve(context: Context, id?: string): Promise<number> {
  const note = typeof context.flags.note === "string" ? context.flags.note.trim() : "";
  return answer(context, "approve", { answer: "approved", ...(note ? { note } : {}) }, id);
}

export function revise(context: Context, note: string, id?: string): Promise<number> {
  return answer(context, 'revise "<what to change>"', { answer: "revise", note }, id);
}

export async function reply(context: Context, content: string, id?: string): Promise<number> {
  const { api, server } = context;
  const stage = getStage(context);
  const chat = await findChat(context, 'reply "<message>"', id);
  const { blueprintRunId, canStopTask } = chat;
  const open = getOpenGates(chat);
  // It could be meant as an answer, unless they named a stage that's still working.
  if (open.length > 0 && stage === undefined) {
    throw new CliError(`${chat.id} is waiting for an approval. Answer it with:\n${describeHowToAnswer(chat, open, server.sameServer)}`, 2, "bad_input");
  }
  if (chat.request.state === "stopping") throw new CliError(`${chat.id} is stopping, so it can't take a message.`, 2, "conflict");
  const working = chat.activeRuns.filter(({ status }) => status !== "cancelling");
  const [activeRun, another] = stage === undefined ? working : working.filter(({ stageName }) => stageName === stage);
  if (another || (stage !== undefined && !activeRun)) {
    const names = working.flatMap(({ stageName }) => (stageName ? [cleanText(stageName)] : [])).join(", ");
    throw new CliError(
      another
        ? `Several agents are working on ${chat.id}. Say which with --stage: ${names}.`
        : `No agent is working on '${cleanText(stage)}' in ${chat.id}.${names ? ` These are: ${names}.` : ""}`,
      2,
      "bad_input",
    );
  }
  if (blueprintRunId && !activeRun) {
    throw new CliError(
      canStopTask
        ? `No agent is working on ${chat.id} right now. Try again in a moment.`
        : `${chat.id} has ended, so it can't take a message. Send new work with '${COMMAND} send', or carry on from ${api.getChatUrl(chat.id)}`,
      2,
      "bad_input",
    );
  }
  await post(
    context,
    `/api/v1/runs/${encodeURIComponent(activeRun?.id ?? chat.id)}/followups`,
    { content },
    `Your message may have arrived. Check before you send it again: ${COMMAND} follow ${chat.id}${server.sameServer}`,
  );
  return report(
    context,
    chat,
    "sent",
    activeRun?.status === "running" ? "Sent. The agent reads it when it finishes what it's doing now." : "Sent.",
  );
}

export async function stop(context: Context, id?: string): Promise<number> {
  const chat = await findChat(context, "stop", id);
  const { activeRun, blueprintRunId, canStopTask, request } = chat;
  if (request.isOpeningPr) throw new CliError(`${chat.id} is opening its pull request, so it can't be stopped any more.`, 2, "conflict");
  if (request.state === "stopping") return report(context, chat, "stopping", "Already stopping.");
  if (request.state === "stopped") return report(context, chat, "stopped", "Already stopped.");
  if (!canStopTask && !activeRun) throw new CliError(`${chat.id} has already ended.`, 2, "conflict");

  const path = blueprintRunId && canStopTask ? `/api/tasks/${encodeURIComponent(blueprintRunId)}/cancel` : `/api/v1/runs/${encodeURIComponent(activeRun!.id)}/cancel`;
  const { task, run } = await post<{ task?: BlueprintRunRecord; run?: RunRecord }>(
    context,
    path,
    {},
    "It may be stopping. It's safe to run the same command again.",
  );
  const status = (task ?? run)?.status;
  if (status === "succeeded" || status === "failed") throw new CliError(`${chat.id} has already ended.`, 2, "conflict");
  return status === "cancelled" ? report(context, chat, "stopped", "Stopped.") : report(context, chat, "stopping", "Stopping.");
}
