import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { CliError } from "./cli-error.ts";

export function canAsk(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** Asks on the terminal. Check `canAsk` first. What's typed doesn't show when `isSecret`. */
export async function ask(question: string, { isSecret = false } = {}): Promise<string> {
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const terminal = createInterface({
    input: process.stdin,
    output: isSecret ? silent : process.stderr,
    terminal: true,
  });
  // Only now, because until the line above the terminal still shows what's typed or pasted.
  if (isSecret) process.stderr.write(question);
  try {
    return await new Promise<string>((resolve, reject) => {
      const stop = () => reject(new CliError(`${isSecret ? "" : "\n"}Stopped.`, 130));
      // The types of `Interface` leave out that it's an emitter.
      const events = terminal as unknown as NodeJS.EventEmitter;
      events.once("SIGINT", stop);
      events.once("close", stop);
      terminal.question(isSecret ? "" : question, (answer) => resolve(answer.trim()));
    });
  } finally {
    terminal.close();
    if (isSecret) process.stderr.write("\n");
  }
}

/** `isYes` is what pressing Enter means. */
export async function confirm(question: string, { isYes = false } = {}): Promise<boolean> {
  const answer = await ask(`${question} ${isYes ? "[Y/n]" : "[y/N]"} `);
  return answer ? /^y(es)?$/i.test(answer) : isYes;
}
