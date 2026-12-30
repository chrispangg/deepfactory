import { describe, expect, test } from "bun:test";
import { helpTopicFor, renderCommandHelp, suggestCommand, TOP_LEVEL_COMMANDS } from "../src/help.ts";

describe("help topics", () => {
  test("renders usage, flags, examples, and next steps", () => {
    const start = renderCommandHelp("start");
    expect(start).toContain("deepfactory start [dir]");
    expect(start).toContain("Flags:");
    expect(start).toContain("--sandbox <kind>");
    expect(start).toContain("Examples:");
    expect(start).toContain("deepfactory start examples/sample-factory --harness mock --sandbox local");
    expect(start).toContain("Next:");

    const send = renderCommandHelp("send");
    expect(send).toContain('deepfactory send "<what to do>"');
    expect(send).toContain("deepfactory approve");
  });

  test("resolves subcommand help and falls back to the top-level command", () => {
    expect(helpTopicFor("agent", ["run", "<prompt>"])).toBe("agent run");
    expect(helpTopicFor("agent", ["--server", "http://localhost:4310"])).toBe("agent");
    expect(helpTopicFor("validate", ["examples/sample-factory"])).toBe("validate");
  });

  test("unknown topics have no help", () => {
    expect(renderCommandHelp("not-a-command")).toBeUndefined();
  });

  test("every top-level command has a help topic", () => {
    for (const command of TOP_LEVEL_COMMANDS) {
      expect(renderCommandHelp(command)).toContain(`deepfactory ${command}`);
    }
  });
});

describe("command suggestions", () => {
  test("suggests the closest command for common typos", () => {
    expect(suggestCommand("valdate")).toBe("validate");
    expect(suggestCommand("agnt")).toBe("agent");
    expect(suggestCommand("startt")).toBe("start");
    expect(suggestCommand("srv")).toBe("serve");
  });

  test("returns nothing for exact matches or unrelated words", () => {
    expect(suggestCommand("start")).toBeUndefined();
    expect(suggestCommand("frobnicate")).toBeUndefined();
    expect(suggestCommand("")).toBeUndefined();
  });
});
