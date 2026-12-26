import { expect, test } from "bun:test";
import type { Chat, Turn } from "@deepagentsdk/factory-web/chat/build-chat";
import { createChatPrinter, toChatLines } from "../src/chat-lines.ts";

const AT = "2026-01-01T00:00:00.000Z";
const say = (id: string, text: string) => ({ kind: "text" as const, id, text, at: AT });
const inStage = (name: string, ...activity: Turn["activity"]): Turn => ({
  id: `turn-${activity[0]?.id}`,
  stage: { runId: `run-${name}`, label: name, visit: 1 },
  activity,
  startedAt: AT,
  endedAt: AT,
});
const toChat = (...turns: Turn[]) => ({ turns, gates: [] }) as unknown as Chat;

function print(...chats: Chat[]): string {
  let output = "";
  const printer = createChatPrinter((text) => (output += text));
  for (const chat of chats) printer.show(toChatLines(chat));
  return output;
}

test("prints only what's new, and names the stage again when the work goes back to it", () => {
  const first = toChat(inStage("Web", say("1", "one")));
  const second = toChat(inStage("Web", say("1", "one")), inStage("API", say("2", "two")));
  const third = toChat(inStage("Web", say("1", "one"), say("3", "late")), inStage("API", say("2", "two")));
  expect(print(first, second, second, third)).toBe("\nWeb\n  one\n\nAPI\n  two\n\nWeb\n  late\n");
});

test("shows a tool call once, from when it starts until it fails", () => {
  const step = { id: "4", name: "Bash", input: { command: "bun test\nmore" }, startedAt: AT };
  const running = toChat({ ...inStage("Web"), live: { status: "running", step } });
  const failed = toChat(inStage("Web", { kind: "tools", id: "4", at: AT, steps: [{ ...step, output: "", isError: true }] }));
  expect(print(running, failed)).toBe("\nWeb\n  $ bun test\n  ! Failed\n");
});

test("shows the command an agent ran, without the shell around it", () => {
  const steps = [
    { id: "1", name: "command_execution", input: { command: `/bin/bash -lc "bun test"` }, startedAt: AT },
    { id: "2", name: "Read", input: { path: "src/cart.js" }, startedAt: AT, isError: true },
  ];
  expect(print(toChat(inStage("Web", { kind: "tools", id: "1", at: AT, steps })))).toBe(
    "\nWeb\n  $ bun test\n  · Read src/cart.js\n  ! Read failed\n",
  );
});

test("text from an agent can't control the terminal", () => {
  const text = "\u001b]0;owned\u0007line one\r\nline\u009b2J two";
  expect(print(toChat(inStage("Web", say("1", text))))).toBe("\nWeb\n  ]0;ownedline one\n  line2J two\n");
});

test("shows a question once, when it's asked and after it's answered", () => {
  const asked = { ...toChat(), gates: [{ id: "gate-1", prompt: "Is it good?", status: "open" }] } as unknown as Chat;
  const lead = { kind: "answer" as const, gateId: "gate-1", question: "Is it good?", answer: "revise", note: "Bigger", by: "sam" };
  const answered = toChat({ id: "answer", lead, activity: [], startedAt: AT, endedAt: AT });
  expect(print(asked, answered)).toBe("\nNeeds approval: Is it good?\n↺ Changes requested by sam: Bigger\n");
  expect(print(answered)).toBe(print(asked, answered));
});

test("keeps every question and answer with its stage when several are open", () => {
  const toGate = (stage: string, status: string) => ({ id: stage, runId: `run-${stage}`, prompt: "Is it good?", status });
  const withGates = (chat: Chat, api: string, web: string) =>
    ({ ...chat, gates: [toGate("API", api), toGate("Web", web)] }) as unknown as Chat;
  const answer = (gateId: string): Turn => ({
    id: `answer-${gateId}`,
    lead: { kind: "answer", gateId, question: "Is it good?", answer: "approved" },
    activity: [],
    startedAt: AT,
    endedAt: AT,
  });
  const work = [inStage("API", say("1", "one")), inStage("Web", say("2", "two"))];
  expect(
    print(
      withGates(toChat(...work), "open", "open"),
      withGates(toChat(...work, answer("Web")), "open", "answered"),
      withGates(toChat(...work, answer("Web"), answer("API"), inStage("Ship", say("3", "three"))), "answered", "answered"),
    ),
  ).toBe(
    [
      "\nAPI\n  one\n\nWeb\n  two\n",
      "\nAPI\n\nNeeds approval: Is it good?\n",
      "\nWeb\n\nNeeds approval: Is it good?\n✓ Approved\n",
      "\nAPI\n\nNeeds approval: Is it good?\n✓ Approved\n",
      "\nShip\n  three\n",
    ].join(""),
  );
});
