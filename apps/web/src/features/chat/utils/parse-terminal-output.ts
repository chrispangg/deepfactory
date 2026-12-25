export interface TerminalSpan {
  text: string;
  className?: string;
}

/** Black is lightened, because it would be invisible on the dark page. */
const COLORS = [
  "text-zinc-500",
  "text-rose-400",
  "text-emerald-400",
  "text-amber-300",
  "text-sky-400",
  "text-fuchsia-400",
  "text-cyan-300",
  "text-zinc-200",
];

/**
 * In order: colours and text styles, other cursor and screen commands, titles and links, the remaining
 * escapes, then control characters and the marks that reverse the direction of text. An unfinished title
 * or link ends with its line, so it can't hide the output after it.
 */
const ESCAPES =
  /(?:\x1b\[|\x9b)([\d;:]*)m|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|\x1b[ -/]*[0-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

interface Style {
  color?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** Leaves out backgrounds, hidden text and exact colours, which could make text impossible to see. */
function applyStyle(style: Style, params: string): Style {
  let next = style;
  const codes = params.split(";");
  for (let i = 0; i < codes.length; i += 1) {
    const code = Number.parseInt(codes[i] || "0", 10);
    if (code === 0) next = {};
    else if (code === 1) next = { ...next, bold: true };
    else if (code === 2) next = { ...next, dim: true };
    else if (code === 3) next = { ...next, italic: true };
    else if (code === 4) next = { ...next, underline: true };
    else if (code === 22) next = { ...next, bold: false, dim: false };
    else if (code === 23) next = { ...next, italic: false };
    else if (code === 24) next = { ...next, underline: false };
    else if (code >= 30 && code <= 37) next = { ...next, color: COLORS[code - 30] };
    else if (code >= 90 && code <= 97) next = { ...next, color: COLORS[code - 90] };
    else if (code === 39) next = { ...next, color: undefined };
    else if (code === 38 || code === 48) {
      const isPalette = codes[i + 1] === "5";
      if (code === 38) {
        const index = isPalette ? Number(codes[i + 2]) : Number.NaN;
        next = { ...next, color: index < 16 ? COLORS[index % 8] : undefined };
      }
      // The colour's own numbers follow, unless colons keep them together.
      if (!codes[i]!.includes(":")) i += isPalette ? 2 : 4;
    }
  }
  return next;
}

function toClassName({ color, bold, dim, italic, underline }: Style): string | undefined {
  const names = [
    color,
    bold && "font-semibold",
    dim && "opacity-70",
    italic && "italic",
    underline && "underline",
  ].filter(Boolean);
  return names.length > 0 ? names.join(" ") : undefined;
}

const CONTROL_CHARACTERS =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * For commands and what people and agents wrote. Only the characters themselves go, so nothing written
 * around them can be hidden.
 */
export function removeControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, "");
}

/** A progress bar redraws its line after a carriage return, so only the last version counts. */
function keepLastRedraw(line: string): string {
  const text = line.replace(/\r+$/, "");
  return text.slice(text.lastIndexOf("\r") + 1);
}

/** Splits output into plain text and its colours. Everything else a terminal would act on is removed. */
export function parseTerminalOutput(output: string): TerminalSpan[] {
  const text = output.includes("\r") ? output.split("\n").map(keepLastRedraw).join("\n") : output;
  const spans: TerminalSpan[] = [];
  let style: Style = {};
  let start = 0;
  const push = (end: number) => {
    if (end <= start) return;
    const part = text.slice(start, end);
    const className = toClassName(style);
    const last = spans.at(-1);
    if (last && last.className === className) last.text += part;
    else spans.push({ text: part, className });
  };
  for (const match of text.matchAll(ESCAPES)) {
    push(match.index);
    start = match.index + match[0].length;
    if (match[1] !== undefined) style = applyStyle(style, match[1]);
  }
  push(text.length);
  return spans;
}

/** The last part of a long text, from the start of a line where there is one. */
export function takeEnd(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.length - limit;
  const lineEnd = text.indexOf("\n", cut);
  return text.slice(lineEnd === -1 ? cut : lineEnd + 1);
}
