/** Rewrites `src/model-prices.json` from models.dev. Run it before a release. */
interface Cost {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  tiers?: Array<Cost & { tier: { type: string; size: number } }>;
}
interface Provider {
  models: Record<string, { id: string; cost?: Cost }>;
}

const response = await fetch("https://models.dev/api.json");
if (!response.ok) throw new Error(`models.dev answered ${response.status}.`);
const providers = (await response.json()) as Record<string, Provider>;

const toPrice = ({ input, output, cache_read, cache_write }: Cost) => ({
  input,
  output,
  ...(cache_read !== undefined ? { cacheRead: cache_read } : {}),
  ...(cache_write !== undefined ? { cacheWrite: cache_write } : {}),
});

const lines: string[] = [];
for (const name of ["anthropic", "openai", "google", "deepseek", "openrouter"]) {
  for (const { id, cost } of Object.values(providers[name]!.models).sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (!cost || cost.input < 0 || cost.output < 0) continue;
    const tier = cost.tiers?.find((candidate) => candidate.tier.type === "context");
    const price = { ...toPrice(cost), ...(tier ? { above: { inputTokens: tier.tier.size, ...toPrice(tier) } } : {}) };
    lines.push(`  ${JSON.stringify(id)}: ${JSON.stringify(price)}`);
  }
}
await Bun.write(new URL("../src/model-prices.json", import.meta.url), `{\n${lines.join(",\n")}\n}\n`);
console.log(`Saved the prices of ${lines.length} models.`);
