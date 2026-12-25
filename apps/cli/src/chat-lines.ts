import type { Activity, Chat, TurnLead } from "@specfoundry/web/chat/build-chat";
import { isCommand, summarizeInput, type ToolStep } from "@specfoundry/web/chat/describe-steps";
import { describeVisit } from "@specfoundry/web/stages";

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
  return [{ id: item.id, text: indent(item.text, item.kind === "text" ? "  " : "  ! ") }];
}

function describeAnswer({ answer, by, note }: Extract<TurnLead, { kind: "answer" }>): string {
  const what = { approved: "✓ Approved", revise: "↺ Changes requested" }[answer] ?? `✓ Answered '${answer}'`;
  return indent(`${what}${by ? ` by ${by}` : ""}${note ? `: ${note}` : ""}`, "");
}

/** Everything in the chat, in the order the web page shows it. Queued messages come once the agent reads them. */
export function toChatLines(chat: Chat): ChatLine[] {
  const lines: ChatLine[] = [];
  let heading: ChatLine["heading"];
  // Several can be open at once, and they can be answered in any order.
  const toQuestion = (gateId: string, question: string): ChatLine => ({
    id: `question:${gateId}`,
    text: `\n${indent(question, "Needs approval: ")}`,
  });

  for (const { id, lead, stage, activity, running } of chat.turns) {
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
    }
    const work = [...activity.flatMap(toActivityLines), ...(running ? toStepLines(running) : [])];
    lines.push(...work.map((line) => ({ ...line, ...(heading ? { heading } : {}) })));
  }
  if (chat.gate) lines.push(toQuestion(chat.gate.id, chat.gate.prompt));
  return lines;
}

/** Prints only what it hasn't printed yet. */
export function createChatPrinter(print: (text: string) => void) {
  const printed = new Set<string>();
  const texts = new Set<string>();
  let headingId: string | undefined;
  let lastId: string | undefined;
  return {
    show(lines: ChatLine[]): void {
      for (const { id, text, heading, question } of lines) {
        if (printed.has(id)) continue;
        printed.add(id);
        texts.add(text);
        if (heading && heading.id !== headingId) print(`${heading.text}\n`);
        headingId = heading?.id;
        if (question && question.id !== lastId) print(`${question.text}\n`);
        lastId = id;
        print(`${text}\n`);
      }
    },
    skip: (id: string) => printed.add(id),
    hasShownError: (message: string) => texts.has(indent(message, "  ! ")),
  };
}
