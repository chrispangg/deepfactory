export interface DiffLine {
  kind: "context" | "removed" | "added";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

const MAX_LCS_CELLS = 400_000;

/**
 * Computes a clean line-by-line diff between `original` and `updated`.
 * Trims identical leading/trailing lines first so edits to large files stay fast.
 */
export function computeLineDiff(original: string, updated: string): DiffLine[] {
  const a = original.split("\n");
  const b = updated.split("\n");

  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start += 1;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const rows: DiffLine[] = [];
  for (let i = 0; i < start; i += 1) {
    rows.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: a[i]! });
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    for (let i = 0; i < midA.length; i += 1) {
      rows.push({ kind: "removed", oldLine: start + i + 1, newLine: null, text: midA[i]! });
    }
    for (let j = 0; j < midB.length; j += 1) {
      rows.push({ kind: "added", oldLine: null, newLine: start + j + 1, text: midB[j]! });
    }
  } else {
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        rows.push({
          kind: "context",
          oldLine: start + i + 1,
          newLine: start + j + 1,
          text: midA[i]!,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        rows.push({ kind: "removed", oldLine: start + i + 1, newLine: null, text: midA[i]! });
        i += 1;
      } else {
        rows.push({ kind: "added", oldLine: null, newLine: start + j + 1, text: midB[j]! });
        j += 1;
      }
    }
    while (i < m) {
      rows.push({ kind: "removed", oldLine: start + i + 1, newLine: null, text: midA[i]! });
      i += 1;
    }
    while (j < n) {
      rows.push({ kind: "added", oldLine: null, newLine: start + j + 1, text: midB[j]! });
      j += 1;
    }
  }

  for (let i = endA, j = endB; i < a.length; i += 1, j += 1) {
    rows.push({ kind: "context", oldLine: i + 1, newLine: j + 1, text: a[i]! });
  }

  return rows;
}
