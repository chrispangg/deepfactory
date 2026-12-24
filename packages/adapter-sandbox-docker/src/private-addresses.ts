import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

function createBlockList(ranges: string[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [address = "", prefix] = range.split("/");
    list.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4");
  }
  return list;
}

/** This machine, its link, cloud metadata services, and addresses that aren't one machine. */
const NEVER = createBlockList([
  "0.0.0.0/8",
  "127.0.0.0/8",
  "168.63.129.16/32",
  "169.254.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/127",
  "fd00:ec2::254/128",
  "fe80::/10",
  "ff00::/8",
]);

const PRIVATE = createBlockList([
  "10.0.0.0/8",
  "100.64.0.0/10",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  // These hold an IPv4 address, which could be a private one.
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "2002::/16",
  "fc00::/7",
]);

function isListed(list: BlockList, address: string): boolean {
  return list.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

/** `::ffff:7f00:1` and `::ffff:127.0.0.1` both reach 127.0.0.1. */
function unmapIPv4(address: string): string {
  if (isIP(address) !== 6) return address;
  const canonical = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const [high, low] = [Number.parseInt(mapped[1]!, 16), Number.parseInt(mapped[2]!, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/**
 * The addresses of `host` that a sandbox may connect to. Connect to one of these, not to the name,
 * because the name could lead somewhere else the next time it's looked up.
 */
export async function resolveAllowedAddresses(
  host: string,
  options: { allowPrivate: boolean },
): Promise<string[]> {
  const found = isIP(host)
    ? [host]
    : (await lookup(host, { all: true, order: "ipv4first" })).map((entry) => entry.address);
  const own = new Set(
    Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map((one) => unmapIPv4(one.address))),
  );
  return found.map(unmapIPv4).filter(
    (address) =>
      !own.has(address) &&
      !isListed(NEVER, address) &&
      (options.allowPrivate || !isListed(PRIVATE, address)),
  );
}
