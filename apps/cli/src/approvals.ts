import type { GateRecord } from "@deepagentsdk/factory-web/api";
import type { Chat } from "@deepagentsdk/factory-web/chat/build-chat";
import { describeQuestion } from "./chat-lines.ts";
import { COMMAND } from "./names.ts";
import { cleanText } from "./servers.ts";

/** Oldest first. Stages that run at the same time can each have one, and a stage never has two. */
export const getOpenGates = (chat: Chat): GateRecord[] => chat.gates.filter((gate) => gate.status === "open");

/** The name comes from the server and ends up in a command that people copy. */
const quote = (name: string) => (/^[\w.-]+$/.test(name) ? name : `'${cleanText(name).replaceAll("'", `'\\''`)}'`);

/** The commands that answer these approvals. */
export function describeHowToAnswer(chat: Chat, gates: GateRecord[], sameServer: string): string {
  const areSeveral = getOpenGates(chat).length > 1;
  return gates
    .map(({ stageName, prompt }) => {
      // Another stage that's still working can ask for an approval before someone runs the command.
      const stage = areSeveral || chat.activeRun ? ` --stage ${quote(stageName)}` : "";
      const target = `${chat.id}${stage}${sameServer}`;
      const commands = `  ${COMMAND} approve ${target}\n  ${COMMAND} revise "<what to change>" ${target}`;
      return areSeveral ? `\n${describeQuestion(prompt, cleanText(stageName))}\n${commands}` : commands;
    })
    .join("\n");
}
