import type { Runs } from "./player";

declare global {
  /** Filled in by `build.ts`. */
  const __RUNS__: Runs;
  const __NAME__: string;
}
