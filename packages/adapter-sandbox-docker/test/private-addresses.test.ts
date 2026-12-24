import { expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { resolveAllowedAddresses } from "../src/private-addresses.ts";

const own = Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map((one) => one.address));

test.each([
  "127.0.0.1",
  "127.1.2.3",
  "0.0.0.0",
  "localhost",
  "::1",
  "::",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "169.254.169.254",
  "168.63.129.16",
  "fd00:ec2::254",
  "fe80::1",
  ...own,
])("sandboxes never reach %s, even when it's allowed", async (host) => {
  expect(await resolveAllowedAddresses(host, { allowPrivate: true })).toEqual([]);
});

test.each(["10.9.8.7", "172.31.9.8", "192.168.99.98", "100.64.9.8", "::ffff:10.9.8.7", "fd12::9", "64:ff9b::a09:807"])(
  "sandboxes reach %s only when it's allowed",
  async (host) => {
    expect(await resolveAllowedAddresses(host, { allowPrivate: false })).toEqual([]);
    expect(await resolveAllowedAddresses(host, { allowPrivate: true })).toHaveLength(1);
  },
);

test.each(["1.1.1.1", "172.32.0.1", "2606:4700::1111"])("sandboxes reach %s", async (host) => {
  expect(await resolveAllowedAddresses(host, { allowPrivate: false })).toEqual([host]);
});
