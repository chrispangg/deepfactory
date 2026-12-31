/** Small edit-distance helper for "Did you mean" suggestions. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + cost,
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

export function suggestClosest(
  input: string,
  candidates: readonly string[],
  { max = 2, maxSuggestions = 3 }: { max?: number; maxSuggestions?: number } = {},
): string[] {
  const scored = [...new Set(candidates)].map((candidate) => ({
    candidate,
    distance: editDistance(input.toLowerCase(), candidate.toLowerCase()),
  }));
  const threshold = Math.max(max, Math.ceil(input.length / 3));
  return scored
    .filter(({ candidate, distance }) => {
      if (distance === 0) return false;
      if (distance <= threshold) return true;
      // Prefix/contains typo tolerance for longer flags/commands.
      return candidate.toLowerCase().includes(input.toLowerCase()) && input.length >= 3;
    })
    .sort((a, b) => a.distance - b.distance || a.candidate.localeCompare(b.candidate))
    .slice(0, maxSuggestions)
    .map(({ candidate }) => candidate);
}

export function didYouMeanSuffix(input: string, candidates: readonly string[]): string {
  const suggestions = suggestClosest(input, candidates);
  if (suggestions.length === 0) return "";
  if (suggestions.length === 1) return ` Did you mean '${suggestions[0]}'?`;
  return ` Did you mean one of: ${suggestions.join(", ")}?`;
}
