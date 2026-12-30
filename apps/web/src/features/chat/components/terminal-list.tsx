import { memo, useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import type { Activity, Turn, TurnLead } from "../utils/build-chat";
import { isCommand, summarizeInput } from "../utils/describe-steps";
import {
  parseTerminalOutput,
  removeControlCharacters,
  takeEnd,
} from "../utils/parse-terminal-output";
import { LiveTurnLine, StageHeading } from "./turn-list";

const SHOWN_AT_FIRST = 2_000;
const SHOWN_PER_CLICK = 100_000;

const LINK_CLASS =
  "rounded-md text-muted-foreground underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal";

function Output({ text }: { text: string }) {
  const [limit, setLimit] = useState(SHOWN_AT_FIRST);
  const output = useMemo(() => text.replace(/^\n+|\s+$/g, ""), [text]);
  const shown = takeEnd(output, limit);
  const spans = useMemo(() => parseTerminalOutput(shown), [shown]);
  if (!output) return null;
  return (
    <div className="text-muted-foreground">
      {shown.length < output.length && (
        <button
          type="button"
          className={LINK_CLASS}
          onClick={() => setLimit((current) => current + SHOWN_PER_CLICK)}
        >
          Show earlier output
        </button>
      )}
      <div>
        {spans.map((span, index) => (
          <span key={index} className={span.className}>
            {span.text}
          </span>
        ))}
      </div>
    </div>
  );
}

function Command({ text }: { text: string }) {
  const [isWhole, setIsWhole] = useState(false);
  const isCut = !isWhole && text.length > SHOWN_AT_FIRST;
  return (
    <div className="text-foreground">
      <span className="text-signal-text select-none">$ </span>
      {removeControlCharacters(isCut ? text.slice(0, SHOWN_AT_FIRST) : text)}
      {isCut && (
        <button type="button" className={cn(LINK_CLASS, "block")} onClick={() => setIsWhole(true)}>
          Show the whole command
        </button>
      )}
    </div>
  );
}

/** Takes plain values, so that new output elsewhere doesn't draw every earlier step again. */
const Step = memo(function Step({
  name,
  target,
  output = "",
  isError = false,
}: {
  name: string;
  target: string;
  output?: string;
  isError?: boolean;
}) {
  const failed = isError && <div className="text-status-fail">Failed</div>;
  if (target && isCommand(name)) {
    return (
      <div>
        <Command text={target} />
        <Output text={output} />
        {failed}
      </div>
    );
  }
  const title = removeControlCharacters(`${name} ${target}`.trim());
  if (!output.trim()) {
    return (
      <div className="text-foreground/90">
        {title}
        {failed}
      </div>
    );
  }
  return (
    <details open={isError}>
      <summary className="cursor-pointer rounded-md text-foreground/90 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal">
        {title}
      </summary>
      <Output text={output} />
      {failed}
    </details>
  );
});

function Entry({ item }: { item: Activity }) {
  switch (item.kind) {
    case "text":
      return <div className="text-foreground">{removeControlCharacters(item.text)}</div>;
    case "error":
      return (
        <div className="text-status-fail">{removeControlCharacters(`Error: ${item.text}`)}</div>
      );
    case "warning":
      return (
        <div className="text-status-warn">{removeControlCharacters(`Warning: ${item.text}`)}</div>
      );
    case "subagent": {
      const title = item.subagent.title || item.subagent.prompt.split("\n")[0] || item.subagent.id;
      const result = item.subagent.errorMessage ?? item.subagent.summary;
      return (
        <div className="text-foreground">
          <span className="text-muted-foreground">[subagent:{item.subagent.status}] </span>
          {removeControlCharacters(title)}
          {result && (
            <div className="text-muted-foreground">{removeControlCharacters(result)}</div>
          )}
        </div>
      );
    }
    case "tools":
      return item.steps.map((step) => (
        <Step
          key={step.id}
          name={step.name}
          target={summarizeInput(step.input)}
          output={step.output}
          isError={step.isError}
        />
      ));
  }
}

function describeLead(lead: TurnLead): { text: string; note?: string } {
  if (lead.kind === "message") return { text: lead.text, note: lead.unsent ? "Not sent" : undefined };
  const by = lead.by ? ` by ${lead.by}` : "";
  if (lead.answer === "approved") {
    return lead.note ? { text: lead.note, note: `Approved${by}` } : { text: `Approved${by}` };
  }
  return {
    text: lead.note || lead.answer,
    note: lead.answer === "revise" ? `Changes requested${by}` : `Answered${by}`,
  };
}

function Lead({ lead }: { lead: TurnLead }) {
  const { text, note } = describeLead(lead);
  return (
    <>
      {lead.kind === "answer" && lead.question && (
        <div className="text-muted-foreground">
          {lead.stage && `${lead.stage}: `}
          {removeControlCharacters(lead.question)}
        </div>
      )}
      <div className="font-medium text-foreground">
        <h3 className="sr-only">You said</h3>
        <span className="text-signal-text select-none">&gt; </span>
        {removeControlCharacters(text)}
        {note && <div className="font-normal text-muted-foreground">{note}</div>}
      </div>
    </>
  );
}

/** The same turns as `TurnList`, shown the way a terminal would print them. */
export const TerminalList = memo(function TerminalList({
  turns,
  isTimed,
}: {
  turns: Turn[];
  /** False for sample data, whose clock stopped long ago. */
  isTimed: boolean;
}) {
  return (
    <div className="df-terminal space-y-3 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">
      {turns.map((turn) => (
        <div key={turn.id} className="space-y-3">
          {turn.lead && <Lead lead={turn.lead} />}
          {turn.stage && <StageHeading stage={turn.stage} />}
          {turn.activity.map((item) => (
            <Entry key={item.id} item={item} />
          ))}
          {turn.live && <LiveTurnLine live={turn.live} isTimed={isTimed} />}
        </div>
      ))}
    </div>
  );
});
