import type {
  EnrichedGate,
  RunDetailResponse,
  RunDiffResponse,
  RunFilesResponse,
  RunRecord,
  BlueprintRunDetailResponse,
  BlueprintRunListItem,
} from "../apps/web/src/types/api";

/** Everything the API said about one task at one moment. */
export interface Frame {
  at: number;
  item: BlueprintRunListItem;
  detail: BlueprintRunDetailResponse;
  gates: EnrichedGate[];
  runs: RunRecord[];
  steps: Record<string, RunDetailResponse>;
  diffs: Record<string, RunDiffResponse>;
  files: Record<string, RunFilesResponse>;
}

/** One task from start to finish. */
export interface Tape {
  prompt: string;
  frames: Frame[];
  /** The last frame before each answer, while the task waits for a person. */
  waits: number[];
  /** What the person asked to change, if they did. */
  note?: string;
}

export interface Recording {
  /** Who did the work, as the demo tells visitors. */
  agent: string;
  /** `owner/name`, as the prompt box lists it. */
  repo: string;
  /** Answers that don't depend on a task, by path. */
  shared: Record<string, unknown>;
  tapes: {
    done: Tape;
    working: Tape;
    /** Waits for one approval. */
    approval: Tape;
    /** The same request, sent back once and then approved. */
    revised: Tape;
    /** What a visitor can start. */
    added: Tape;
  };
}

interface Packed {
  values: unknown[];
  root: unknown;
}

const MIN_SHARED_LENGTH = 40;

/**
 * Each frame repeats most of the one before it, so the file holds each distinct value once, on its
 * own line, and `{ "$": n }` stands for the value at `n`.
 */
export function pack(recording: Recording): string {
  const values: string[] = [];
  const indexes = new Map<string, number>();
  const share = (value: unknown): unknown => {
    const inner = Array.isArray(value)
      ? value.map(share)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, share(item)]))
        : value;
    const text = JSON.stringify(inner);
    if (text === undefined || text.length < MIN_SHARED_LENGTH) return inner;
    if (!indexes.has(text)) indexes.set(text, values.push(text) - 1);
    return { $: indexes.get(text) };
  };
  const root = JSON.stringify(share(recording));
  return `{"root":${root},"values":[\n${values.join(",\n")}\n]}\n`;
}

export function unpack({ values, root }: Packed): Recording {
  const opened = new Map<number, unknown>();
  const open = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(open);
    if (!value || typeof value !== "object") return value;
    if ("$" in value) {
      const index = value.$ as number;
      if (!opened.has(index)) opened.set(index, open(values[index]));
      return opened.get(index);
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, open(item)]));
  };
  return open(root) as Recording;
}
