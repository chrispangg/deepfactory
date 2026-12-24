import type { SandboxWarning } from "@specfoundry/protocol";

const GIB = 1024 ** 3;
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
}

/** Reads the output of `docker info --format "{{.NCPU}} {{.MemTotal}}"`. */
export function parseDockerHost(output: string): DockerHost | undefined {
  const [cpus, memoryBytes] = output.trim().split(/\s+/).map(Number);
  // Docker prints zeros when it can't reach its daemon.
  return cpus && memoryBytes ? { cpus, memoryBytes } : undefined;
}

const formatGb = (bytes: number) => `${Number((bytes / GIB).toFixed(1))} GB`;
const formatCpus = (count: number) => `${count} ${count === 1 ? "CPU" : "CPUs"}`;

/** Turns a runner's `instanceShape` into `docker run` limits, lowered to what the host can give. */
export function fitToHost(
  runnerName: string,
  shape: InstanceShape,
  host: DockerHost | undefined,
): { args: string[]; warning?: SandboxWarning } {
  const args: string[] = [];
  const lowered: string[] = [];

  if (shape.vcpus) {
    const cpus = Math.min(shape.vcpus, host?.cpus ?? Infinity);
    args.push("--cpus", String(cpus));
    if (cpus < shape.vcpus) lowered.push(`${formatCpus(cpus)} instead of ${shape.vcpus}`);
  }

  if (shape.memoryGb) {
    // Docker accepts more memory than the host has. The kernel then kills whatever it picks when the
    // host runs out, which can be the database.
    const most = host
      ? Math.max(host.memoryBytes - RESERVED_MEMORY, host.memoryBytes / 2)
      : Infinity;
    if (shape.memoryGb * GIB > most) {
      args.push("--memory", `${Math.floor(most / MIB)}m`);
      lowered.push(`${formatGb(most)} of memory instead of ${shape.memoryGb} GB`);
    } else {
      args.push("--memory", `${shape.memoryGb}g`);
    }
  }

  if (!host || lowered.length === 0) return { args };
  return {
    args,
    warning: {
      code: "SANDBOX_SIZE_LOWERED",
      message: [
        `This sandbox gets ${lowered.join(" and ")}, because runner '${runnerName}' asks for more than the Docker host can give.`,
        `The host has ${formatCpus(host.cpus)} and ${formatGb(host.memoryBytes)} of memory, and some memory is kept for the server and database.`,
        `To stop this warning, lower instanceShape in runners/${runnerName}.yaml or use a bigger host.`,
      ].join(" "),
    },
  };
}
