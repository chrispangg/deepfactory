import type { SandboxLimits, SandboxWarning } from "@deepagentsdk/factory-protocol";

export const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Kept for the Control Plane, its database and the system, which usually share the Docker host. */
const RESERVED_MEMORY = GIB;

export interface InstanceShape {
  vcpus?: number;
  memoryGb?: number;
}

export interface DockerHost {
  cpus: number;
  memoryBytes: number;
  /** Whether Docker may be able to hold a container's files to a size itself. */
  mayCapDisk: boolean;
}

export const DOCKER_HOST_FORMAT = "{{.NCPU}} {{.MemTotal}} {{.Driver}} {{json .DriverStatus}}";

/** Reads what `docker info` prints for `DOCKER_HOST_FORMAT`. */
export function parseDockerHost(output: string): DockerHost | undefined {
  const [cpus, memoryBytes, driver] = output.trim().split(/\s+/);
  // Docker prints zeros when it can't reach its daemon.
  if (!Number(cpus) || !Number(memoryBytes)) return undefined;
  // Other file systems refuse a size, and Docker's containerd image store ignores it.
  const mayCapDisk = driver === "overlay2" && /"Backing Filesystem","xfs"/.test(output);
  return { cpus: Number(cpus), memoryBytes: Number(memoryBytes), mayCapDisk };
}

const formatGb = (bytes: number) => `${Number((bytes / GIB).toFixed(1))} GB`;
const formatCpus = (count: number) => `${count} ${count === 1 ? "CPU" : "CPUs"}`;

export interface AskedSize {
  runnerName: string;
  /** What the runner asks for. */
  shape?: InstanceShape;
  limits?: Pick<SandboxLimits, "vcpus" | "memoryGb">;
  /** Its author may ask for more than `limits`, which then only fill in what the runner leaves out. */
  isServerFactory?: boolean;
}

/** Works out the `docker run` limits: no more than allowed, and no more than the host can give. */
export function fitToHost(
  { runnerName, shape, limits, isServerFactory }: AskedSize,
  host: DockerHost | undefined,
): { args: string[]; warning?: SandboxWarning } {
  const args: string[] = [];
  const lowered: string[] = [];
  let isHostTooSmall = false;

  const fit = (asked: number | undefined, limit = Infinity, hostMost = Infinity) => {
    const allowed = asked ? (isServerFactory ? asked : Math.min(asked, limit)) : limit;
    const size = Math.min(allowed, hostMost);
    const isLowered = asked !== undefined && size < asked;
    if (isLowered && size < allowed) isHostTooSmall = true;
    return { size, isLowered };
  };

  const cpus = fit(shape?.vcpus, limits?.vcpus, host?.cpus);
  if (cpus.size < Infinity) args.push("--cpus", String(cpus.size));
  if (cpus.isLowered) lowered.push(`${formatCpus(cpus.size)} instead of ${shape?.vcpus}`);

  // Docker accepts more memory than the host has. The kernel then kills whatever it picks when the
  // host runs out, which can be the database.
  const mostMemory = host && Math.max(host.memoryBytes - RESERVED_MEMORY, host.memoryBytes / 2) / GIB;
  const memory = fit(shape?.memoryGb, limits?.memoryGb, mostMemory);
  if (memory.size < Infinity) {
    const value = !Number.isInteger(memory.size) ? `${Math.floor((memory.size * GIB) / MIB)}m` : `${memory.size}g`;
    args.push("--memory", value);
    // Without this, Docker adds as much swap again.
    if (!isServerFactory) args.push("--memory-swap", value);
  }
  if (memory.isLowered) {
    lowered.push(`${formatGb(memory.size * GIB)} of memory instead of ${shape?.memoryGb} GB`);
  }

  if (lowered.length === 0) return { args };
  const reason =
    isHostTooSmall && host
      ? [
          `because runner '${runnerName}' asks for more than the Docker host can give.`,
          `The host has ${formatCpus(host.cpus)} and ${formatGb(host.memoryBytes)} of memory, and some memory is kept for the server and database.`,
          `To stop this warning, lower instanceShape in runners/${runnerName}.yaml or use a bigger host.`,
        ]
      : [
          `because runner '${runnerName}' asks for more than this server gives to a factory from a repo.`,
          `To stop this warning, lower instanceShape in runners/${runnerName}.yaml.`,
        ];
  return {
    args,
    warning: {
      code: "SANDBOX_SIZE_LOWERED",
      message: `This sandbox gets ${lowered.join(" and ")}, ${reason.join(" ")}`,
    },
  };
}
