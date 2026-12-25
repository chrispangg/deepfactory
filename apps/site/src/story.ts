import type { Player, Stage } from "./player";

const WORKING: Record<Stage, string> = { plan: "Planning", build: "Building", check: "Checking", handoff: "Handing off" };
const NOUN: Record<Stage, string> = { plan: "plan", build: "build", check: "check", handoff: "hand-off" };

const list = (words: string[]) =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? "");
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export const stageNoun = (stage: Stage) => NOUN[stage];

/** What a server has saved, for the label on the cart. */
export function describeSaved({ finished }: Player) {
  return finished.length ? `${capital(list(finished.map(stageNoun)))} saved` : "Request saved";
}

/** The recording's words, as something you'd overhear. */
function overhear(player: Player) {
  const [verb, ...rest] = player.doing.split(" ");
  const thing = rest.join(" ");
  if (!verb) return player.visit.stage === "handoff" ? "Writing up what changed." : "Waking up.";
  if (verb === "Read") return `Reading ${thing}.`;
  if (verb === "Edit") return `Editing ${thing}.`;
  if (thing.startsWith("node --test")) return "Running the tests.";
  if (thing.startsWith("git diff")) return "Reading the changes.";
  return "";
}

function describeOutage({ phase, visit, last, run }: Player): [string, string] {
  if (phase === "work") {
    const rest = last ? "Everything finished before it is saved." : "The request is saved.";
    return ["Lights out.", `The ${NOUN[visit.stage]} was cut short. ${rest}`];
  }
  if (phase === "ask") return ["Lights out.", "The plan is saved. It still needs your answer."];
  if (phase === "leave") return ["Lights out.", "All the work is saved. It isn’t out the door yet."];
  if (phase === "done") return ["Lights out.", "Nothing was running. The work had already left."];
  if (phase === "failed") return ["Lights out.", "The task had already stopped. Its finished stages are saved."];
  return ["Lights out.", last ? "Between two stages, so there’s nothing to do again." : `“${run.request}” is saved.`];
}

/** A headline and a line of text for what's going on. */
export function describe(player: Player, hasRestarted: boolean): [string, string] {
  const { phase, visit, last } = player;
  if (!player.isPowered) return describeOutage(player);
  if (player.waking > 0) return ["Power’s back.", "Checking what was running. After a real crash, that can take a minute."];
  if (phase === "failed") return ["Cut short twice.", `So it stopped to wait for you.${last ? " The stages before this one are still done." : ""}`];
  if (phase === "done") {
    return ["Out the door.", `${last?.lines} lines in ${last?.files} files, tested and checked, ready for you to review.`];
  }
  if (phase === "leave") return ["Off it goes.", "All that work leaves as one pull request."];
  if (phase === "ask") {
    return hasRestarted
      ? ["Still your call.", "The plan is safe, and nothing ran without you."]
      : ["It’s your call.", "This one changes prices, so it stopped to ask. It’ll wait all night if it has to."];
  }
  if (phase === "travel") {
    if (!last) return ["A request comes in.", `“${player.run.request}.”`];
    if (last.stage === "check" && visit.stage === "build") {
      return ["Sent back.", "The check failed: no test uses the same code twice."];
    }
    if (last.answer === "revise") return ["Sent back.", "It’ll plan again, with your note."];
    if (last.asks) return ["Approved.", "On to the build."];
    return ["Moving on.", ""];
  }
  if (player.isSecondAttempt) return [`${WORKING[visit.stage]}, second try.`, `Same stage, new sandbox. ${overhear(player)}`];
  return [`${WORKING[visit.stage]}.`, overhear(player)];
}
