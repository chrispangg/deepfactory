import { expect, test } from "bun:test";

test("commits made by tests, and by the processes they start, aren't signed", async () => {
  const command = ["git", "config", "commit.gpgsign"];
  const nested = ["bun", "-e", `process.stdout.write(Bun.spawnSync(${JSON.stringify(command)}).stdout)`];
  expect(Bun.spawnSync(command).stdout.toString()).toBe("false\n");
  expect(Bun.spawnSync({ cmd: command }).stdout.toString()).toBe("false\n");
  expect(await new Response(Bun.spawn(command, { stdout: "pipe" }).stdout).text()).toBe("false\n");
  expect(Bun.spawnSync(nested).stdout.toString()).toBe("false\n");
});
