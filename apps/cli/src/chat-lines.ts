import type { Activity, Chat, TurnLead } from "@deepagentsdk/factory-web/chat/build-chat";
import { isCommand, summarizeInput, type ToolStep } from "@deepagentsdk/factory-web/chat/describe-steps";
import { describeVisit } from "@deepagentsdk/factory-web/stages";

/** One thing to print. The ID stays the same each time the chat is loaded, so nothing is printed twice. */
export interface ChatLine {
  id: string;
  text: string;
  /** The stage it belongs under. */
  heading?: { id: string; text: string };
  /** The question it answers, which is shown again if something else came after it. */
  question?: ChatLine;
}

const STEP_LENGTH = 120;

/** Agents write these, so they lose whatever could move the cursor or change what the terminal shows. */
const clean = (text: string) => text.replace(/[^\P{Cc}\n\t]/gu, "");

const indent = (text: string, first = "  ") => `${first}${clean(text).trim().replaceAll("\n", "\n  ")}`;

function toStepLines(step: ToolStep): ChatLine[] {
  const [target = ""] = summarizeInput(step.input).split("\n");
  // The same as in the web chat's terminal view.
  const hasCommand = Boolean(target) && isCommand(step.name);
  const call = clean(hasCommand ? target : `${step.name} ${target}`).trim();
  const text = `  ${hasCommand ? "$" : "·"} ${call.length > STEP_LENGTH ? `${call.slice(0, STEP_LENGTH)}…` : call}`;
  const failure = `  ! ${hasCommand ? "Failed" : `${clean(step.name)} failed`}`;
  return [{ id: step.id, text }, ...(step.isError ? [{ id: `${step.id}:failed`, text: failure }] : [])];
}

function toActivityLines(item: Activity): ChatLine[] {
  if (item.kind === "tools") return item.steps.flatMap(toStepLines);
  if (item.kind === "subagent") {
    const { subagent } = item;
    const title = subagent.title || subagent.prompt.split("\n")[0] || subagent.id;
    const result = subagent.errorMessage ?? subagent.summary;
    return [
      { id: item.id, text: indent(`[subagent:${subagent.status}] ${title}`, "  ") },
      ...(result ? [{ id: `${item.id}:result`, text: indent(result, "    ") }] : []),
    ];
  }
  return [{ id: item.id, text: indent(item.text, item.kind === "text" ? "  " : "  ! ") }];
}

export function describeAnswer({ answer, by, note }: Omit<Extract<TurnLead, { kind: "answer" }>, "kind" | "gateId" | "question">): string {
  const what = { approved: "✓ Approved", revise: "↺ Changes requested" }[answer] ?? `✓ Answered '${answer}'`;
  return indent(`${what}${by ? ` by ${by}` : ""}${note ? `: ${note}` : ""}`, "");
}

export const describeQuestion = (question: string, label = "Needs approval") => indent(question, `${label}: `);

/** Everything in the chat, in the order the web page shows it. Queued messages come once the agent reads them. */
export function toChatLines(chat: Chat): ChatLine[] {
  const lines: ChatLine[] = [];
  let heading: ChatLine["heading"];
  const headings = new Map<string, ChatLine["heading"]>();
  // Several can be open at once, and they can be answered in any order.
  const toQuestion = (gateId: string, question: string): ChatLine => ({
    id: `question:${gateId}`,
    text: `\n${describeQuestion(question)}`,
    heading: headings.get(chat.gates.find(({ id }) => id === gateId)?.runId ?? ""),
  });

  for (const { id, lead, stage, activity, live } of chat.turns) {
    if (lead?.kind === "answer") {
      const question = lead.question ? toQuestion(lead.gateId, lead.question) : undefined;
      if (question) lines.push(question);
      lines.push({ id, text: describeAnswer(lead), question });
    } else if (lead) {
      lines.push({ id, text: `\n${indent(lead.text, "> ")}${lead.unsent ? "\n  (not sent)" : ""}` });
    }
    if (stage) {
      const text = clean([stage.label, describeVisit(stage.visit)].filter(Boolean).join(", "));
      heading = { id: stage.runId, text: `\n${text}` };
      headings.set(stage.runId, heading);
    }
    const work = [...activity.flatMap(toActivityLines), ...(live?.step ? toStepLines(live.step) : [])];
    lines.push(...work.map((line) => ({ ...line, ...(heading ? { heading } : {}) })));
  }
  for (const { id, prompt, status } of chat.gates) if (status === "open") lines.push(toQuestion(id, prompt));
  return lines;
}

/** Prints only what it hasn't printed yet. */
export function createChatPrinter(print: (text: string) => void) {
  const printed = new Set<string>();
  const texts = new Set<string>();
  let headingId: string | undefined;
  let lastId: string | undefined;
  const printLine = ({ id, text, heading }: ChatLine) => {
    if (heading && heading.id !== headingId) print(`${heading.text}\n`);
    headingId = heading?.id;
    lastId = id;
    print(`${text}\n`);
  };
  return {
    show(lines: ChatLine[]): void {
      for (const line of lines) {
        if (printed.has(line.id)) continue;
        printed.add(line.id);
        texts.add(line.text);
        if (line.question && line.question.id !== lastId) printLine(line.question);
        printLine(line);
      }
    },
    skip: (id: string) => printed.add(id),
    hasShownError: (message: string) => texts.has(indent(message, "  ! ")),
  };
}
