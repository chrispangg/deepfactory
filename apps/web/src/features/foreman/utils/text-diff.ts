export interface TextDiffLine {
  kind: "context" | "add" | "delete";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface TextDiffResult {
  lines: TextDiffLine[];
  additions: number;
  deletions: number;
}

const MAX_LCS_CELLS = 250_000;

/**
 * Computes a clean line-by-line diff between two UTF-8 text revisions using LCS.
 * Falls back to a simple prefix/suffix diff for very large documents so the UI stays responsive.
 */
export function computeLineDiff(beforeText: string, afterText: string): TextDiffResult {
  const before = beforeText === "" ? [] : beforeText.split(/\r?\n/);
  const after = afterText === "" ? [] : afterText.split(/\r?\n/);

  // Trim shared prefix and suffix first to shrink the DP matrix.
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before[prefix] === after[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const lines: TextDiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    lines.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: before[i]! });
  }

  const midA = before.slice(prefix, before.length - suffix);
  const midB = after.slice(prefix, after.length - suffix);
  let additions = 0;
  let deletions = 0;

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    for (let i = 0; i < midA.length; i++) {
      lines.push({ kind: "delete", oldLine: prefix + i + 1, text: midA[i]! });
      deletions += 1;
    }
    for (let j = 0; j < midB.length; j++) {
      lines.push({ kind: "add", newLine: prefix + j + 1, text: midB[j]! });
      additions += 1;
    }
  } else {
    const m = midA.length;
    const n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const width = n + 1;

    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * width + j]!;
          const right = dp[i * width + (j + 1)]!;
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        lines.push({
          kind: "context",
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: midA[i]!,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        lines.push({ kind: "delete", oldLine: prefix + i + 1, text: midA[i]! });
        deletions += 1;
        i += 1;
      } else {
        lines.push({ kind: "add", newLine: prefix + j + 1, text: midB[j]! });
        additions += 1;
        j += 1;
      }
    }
    while (i < m) {
      lines.push({ kind: "delete", oldLine: prefix + i + 1, text: midA[i]! });
      deletions += 1;
      i += 1;
    }
    while (j < n) {
      lines.push({ kind: "add", newLine: prefix + j + 1, text: midB[j]! });
      additions += 1;
      j += 1;
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = before.length - suffix + k;
    const newIdx = after.length - suffix + k;
    lines.push({
      kind: "context",
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      text: before[oldIdx]!,
    });
  }

  return { lines, additions, deletions };
}
