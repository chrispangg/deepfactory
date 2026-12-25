import type { ProcessExecutor } from "./docker-provider.ts";
import { GIB } from "./host-limits.ts";

/** How much more a sandbox may write while its work is saved, before it's removed. */
const SAVE_BYTES = GIB;
/** What Docker's disk must keep free, unless it had less than twice this when the run started. */
const MIN_FREE_BYTES = 2 * GIB;
const MIN_FREE_FILES = 0.02;
/** A sandbox that takes longer than this to measure has far too many files. */
const MEASURE_TIMEOUT_MS = 60_000;
const MAX_DELAY_MS = 15_000;

const UNITS: Record<string, number> = { B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };

/** Reads a size as Docker prints it, such as "1.5GB". */
export function parseDockerSize(text: string): number {
  const [, amount = "0", unit = "B"] = /^([\d.]+)\s*([kMGT]?B)$/.exec(text.trim()) ?? [];
  return Number(amount) * UNITS[unit]!;
}

interface FreeSpace {
  bytes: number;
  files: number;
  totalFiles: number;
}

export interface DiskWatchOptions {
  docker: string;
  executor: ProcessExecutor;
  containerId: string;
  /** A container that no agent runs in, on the same disk. Without it, that disk isn't watched. */
  forwarderId?: string;
  limitGb: number;
  checkMs: number;
  /** Whether this sandbox is the one to stop when Docker's disk is almost full. */
  isFirstToStop: () => boolean;
  onLimit: (message: string) => void;
  /** Removes the sandbox, because it goes on writing after `onLimit`. */
  remove: () => void;
}

/**
 * Measures a sandbox's files every few seconds. Most Docker hosts can't hold a container to a size,
 * so an agent that writes fast goes past the limit before this sees it. Docker also leaves some
 * files out of the size, such as deleted ones that are still open. Watching how much of the disk is
 * free catches those before the disk is full.
 */
export class DiskWatch {
  /** As last measured. */
  usedBytes = 0;
  private usedAtLimit?: number;
  private isStopped = false;
  private wake?: () => void;

  constructor(private readonly options: DiskWatchOptions) {}

  start(): void {
    this.watch().catch((err) => console.error("Can't watch a sandbox's disk use any more:", err));
  }

  stop(): void {
    this.isStopped = true;
    this.wake?.();
  }

  private async watch(): Promise<void> {
    const { checkMs, limitGb } = this.options;
    const [volumes, start] = await Promise.all([this.findVolumes(), this.readFreeSpace()]);
    const minBytes = Math.min(MIN_FREE_BYTES, (start?.bytes ?? 0) / 2);
    const minFiles = Math.min((start?.totalFiles ?? 0) * MIN_FREE_FILES, (start?.files ?? 0) / 2);

    let delay = checkMs;
    while (!this.isStopped) {
      await this.sleep(delay);
      if (this.isStopped) return;
      const startedAt = performance.now();

      const free = start && (await this.readFreeSpace());
      const isDiskFull = free !== undefined && (free.bytes < minBytes || free.files < minFiles);
      const used = await this.measure(volumes);
      if (this.isStopped) return;
      if (used !== undefined) this.usedBytes = used;

      if (this.usedAtLimit !== undefined) {
        if (this.usedBytes > this.usedAtLimit + SAVE_BYTES) return this.options.remove();
      } else if (used === Infinity) {
        this.reachLimit("This run made more files than the server can keep track of.");
      } else if (this.usedBytes > limitGb * GIB) {
        this.reachLimit(`This run used more than ${limitGb} GB of disk, the most a run may use on this server.`);
      } else if (isDiskFull && this.options.isFirstToStop()) {
        this.reachLimit("The server's disk is almost full, and this run was using the most of it.");
      }
      const elapsed = performance.now() - startedAt;
      delay = this.usedAtLimit === undefined ? Math.max(checkMs, Math.min(elapsed * 4, MAX_DELAY_MS)) : checkMs;
    }
  }

  private reachLimit(message: string): void {
    this.usedAtLimit = this.usedBytes;
    this.options.onLimit(message);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Infinity if it takes too long, and undefined if Docker can't say. */
  private async measure(volumes: Set<string>): Promise<number | undefined> {
    const timeout = Promise.withResolvers<"timeout">();
    const timer = setTimeout(() => timeout.resolve("timeout"), MEASURE_TIMEOUT_MS);
    const sizes = Promise.all([
      this.run(["inspect", "--size", "--format", "{{.SizeRw}}", this.options.containerId]),
      volumes.size > 0 ? this.measureVolumes(volumes) : 0,
    ]);
    const measured = await Promise.race([sizes, timeout.promise]).finally(() => clearTimeout(timer));
    if (measured === "timeout") return Infinity;
    const [files, inVolumes] = measured;
    return files === undefined || !/^\d+$/.test(files) ? undefined : Number(files) + inVolumes;
  }

  /** An image can put folders in volumes of their own, which don't count towards the container. */
  private async findVolumes(): Promise<Set<string>> {
    const format = '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}';
    const names = await this.run(["inspect", "--format", format, this.options.containerId]);
    return new Set(names?.split(/\s+/).filter(Boolean));
  }

  private async measureVolumes(volumes: Set<string>): Promise<number> {
    const listed = await this.run(["system", "df", "-v", "--format", "{{json .Volumes}}"]);
    const all = JSON.parse(listed || "[]") as Array<{ Name: string; Size: string }> | null;
    return (all ?? [])
      .filter(({ Name }) => volumes.has(Name))
      .reduce((total, { Size }) => total + parseDockerSize(Size), 0);
  }

  private async readFreeSpace(): Promise<FreeSpace | undefined> {
    const { forwarderId } = this.options;
    if (!forwarderId) return undefined;
    const output = await this.run(["exec", forwarderId, "stat", "-f", "-c", "%a %S %d %c", "/"]);
    const [blocks = 0, blockSize = 0, files = 0, totalFiles = 0] = (output ?? "").split(" ").map(Number);
    return blockSize > 0 ? { bytes: blocks * blockSize, files, totalFiles } : undefined;
  }

  private async run(args: string[]): Promise<string | undefined> {
    const res = await this.options.executor
      .run([this.options.docker, ...args])
      .catch(() => undefined);
    return res?.exitCode === 0 ? res.stdout.trim() : undefined;
  }
}
