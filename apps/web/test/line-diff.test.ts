import { describe, expect, test } from "bun:test";
import { computeLineDiff } from "../src/features/chat/utils/line-diff";

describe("computeLineDiff", () => {
  test("returns all context lines when files are identical", () => {
    const rows = computeLineDiff("a\nb\nc", "a\nb\nc");
    expect(rows).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "a" },
      { kind: "context", oldLine: 2, newLine: 2, text: "b" },
      { kind: "context", oldLine: 3, newLine: 3, text: "c" },
    ]);
  });

  test("marks replaced lines with removed and added rows preserving line numbers", () => {
    const original = "line 1\nprompt: old text\nline 3";
    const updated = "line 1\nprompt: new text\nline 3";
    const rows = computeLineDiff(original, updated);
    expect(rows).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "line 1" },
      { kind: "removed", oldLine: 2, newLine: null, text: "prompt: old text" },
      { kind: "added", oldLine: null, newLine: 2, text: "prompt: new text" },
      { kind: "context", oldLine: 3, newLine: 3, text: "line 3" },
    ]);
  });

  test("handles inserted and deleted lines across multiple hunks", () => {
    const original = "a\nb\nc\nd";
    const updated = "a\nb1\nb2\nc";
    const rows = computeLineDiff(original, updated);
    expect(rows.filter((r) => r.kind === "removed").map((r) => r.text)).toEqual(["b", "d"]);
    expect(rows.filter((r) => r.kind === "added").map((r) => r.text)).toEqual(["b1", "b2"]);
    expect(rows.filter((r) => r.kind === "context").map((r) => r.text)).toEqual(["a", "c"]);
  });
});
