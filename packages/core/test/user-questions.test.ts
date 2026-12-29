import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import {
  createRunScopedToken,
  executeCoordinatorTool,
  MultiAgentMcpServer,
  normalizeUserQuestions,
  parseUserQuestionAnswers,
  UserQuestionValidationError,
} from "../src/index.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-user-questions-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("AskUserQuestion normalization", () => {
  test("every question always gets exactly one (Recommended) option", () => {
    const normalized = normalizeUserQuestions({
      questions: [
        {
          header: "Database",
          question: "Which database should we use?",
          options: [
            { label: "PostgreSQL", description: "Matches production" },
            { label: "SQLite", description: "Simpler locally" },
          ],
        },
        {
          question: "Which features?",
          multiSelect: true,
          options: [
            { label: "Auth" },
            { label: "Billing (Recommended)" },
            { label: "Search" },
          ],
        },
      ],
    });

    expect(normalized).toHaveLength(2);
    expect(normalized[0]!.options.map((option) => option.label)).toEqual([
      "PostgreSQL (Recommended)",
      "SQLite",
    ]);
    expect(normalized[0]!.options[0]!.recommended).toBe(true);
    expect(normalized[0]!.options[1]!.recommended).toBeUndefined();

    expect(normalized[1]!.multiSelect).toBe(true);
    expect(normalized[1]!.options.map((option) => option.label)).toEqual([
      "Auth",
      "Billing (Recommended)",
      "Search",
    ]);
    expect(normalized[1]!.options[1]!.recommended).toBe(true);
  });

  test("rejects missing options and too many options", () => {
    expect(() =>
      normalizeUserQuestions({ questions: [{ question: "Pick", options: [{ label: "Only" }] }] }),
    ).toThrow(UserQuestionValidationError);
    expect(() =>
      normalizeUserQuestions({
        questions: [
          {
            question: "Pick",
            options: [{ label: "A" }, { label: "B" }, { label: "C" }, { label: "D" }, { label: "E" }],
          },
        ],
      }),
    ).toThrow(UserQuestionValidationError);
  });

  test("validates answers against the question's options and preserves custom text", () => {
    const questions = normalizeUserQuestions({
      questions: [
        {
          header: "Database",
          question: "Which database?",
          options: [{ label: "PostgreSQL (Recommended)" }, { label: "SQLite" }],
        },
      ],
    });
    expect(parseUserQuestionAnswers(questions, { Database: "SQLite" })[0]!.text).toBe("SQLite");
    expect(
      parseUserQuestionAnswers(questions, [
        { question: "Which database?", selected: ["PostgreSQL (Recommended)"] },
      ])[0]!.selected,
    ).toEqual(["PostgreSQL (Recommended)"]);
    expect(
      parseUserQuestionAnswers(questions, [{ question: "Which database?", other: "DuckDB" }])[0]!
        .text,
    ).toBe("DuckDB");
    expect(() =>
      parseUserQuestionAnswers(questions, [{ question: "Which database?", selected: ["MySQL"] }]),
    ).toThrow(UserQuestionValidationError);
  });
});

describe("AskUserQuestion MCP tool", () => {
  test("creates a question record, returns recommended-labeled options, and waits for the answer", async () => {
    const dir = makeTempDir();
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    try {
      const now = new Date().toISOString();
      await stateStore.createRun({
        id: "run-q-1",
        scopePath: [],
        workerName: "implementer",
        harnessType: "mock",
        status: "running",
        createdAt: now,
        updatedAt: now,
        startedAt: now,
      });
      const tokenSecret = "question-secret";
      const token = createRunScopedToken("run-q-1", tokenSecret);
      let opened: { id: string } | undefined;
      const mcp = new MultiAgentMcpServer({
        stateStore,
        runEngine: {} as never,
        tokenSecret,
        pollIntervalMs: 10,
        maxWaitMs: 2_000,
        onUserQuestionOpened: (record) => {
          opened = record;
        },
      });

      const call = async (method: string, params?: Record<string, unknown>) => {
        const res = await mcp.handleHttpRequest(
          new Request("http://localhost/api/v1/mcp/multi-agent", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }),
        );
        return (await res.json()) as {
          result?: { isError?: boolean; content?: Array<{ text: string }> };
        };
      };

      const list = await call("tools/list");
      expect(list.result).toBeDefined();
      const pending = call("tools/call", {
        name: "AskUserQuestion",
        arguments: {
          questions: [
            {
              header: "Scope",
              question: "How much should this change touch?",
              options: [
                { label: "Only this package", description: "Smallest risk" },
                { label: "Whole repo" },
              ],
            },
          ],
        },
      });

      const deadline = Date.now() + 1_000;
      while (!opened && Date.now() < deadline) await Bun.sleep(10);
      expect(opened).toBeDefined();
      const stored = await stateStore.getUserQuestion(opened!.id);
      expect(stored?.status).toBe("open");
      expect(stored?.questions[0]!.options[0]!.label).toBe("Only this package (Recommended)");

      const answers = parseUserQuestionAnswers(stored!.questions, [
        { selected: ["Only this package (Recommended)"] },
      ]);
      expect(answers[0]!.text).toBe("Only this package (Recommended)");
      await stateStore.answerUserQuestion(stored!.id, {
        answers,
        answeredBy: "alice",
        answeredAt: new Date().toISOString(),
      });

      const result = await pending;
      expect(result.result?.isError).toBe(false);
      const payload = JSON.parse(result.result!.content![0]!.text) as {
        status: string;
        answers: Array<{ text: string }>;
      };
      expect(payload.status).toBe("answered");
      expect(payload.answers[0]!.text).toBe("Only this package (Recommended)");
      expect((await stateStore.listUserQuestions({ runId: "run-q-1" })).length).toBe(1);
    } finally {
      stateStore.close();
    }
  });

  test("Factory Manager coordinator AskUserQuestion persists workspace questions and waits for the answer", async () => {
    const dir = makeTempDir();
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    try {
      let openedId: string | undefined;
      const pending = executeCoordinatorTool(
        {
          workspace: { id: "ws-q-1", name: "Question workspace" } as never,
          stateStore,
          runEngine: {} as never,
          orchestrator: {} as never,
          maxUserQuestionWaitMs: 2_000,
          userQuestionPollIntervalMs: 10,
          onUserQuestionOpened: (question) => {
            openedId = question.id;
          },
        },
        "AskUserQuestion",
        {
          questions: [
            {
              header: "Release",
              question: "Should I open a draft PR now?",
              options: [{ label: "Yes" }, { label: "Wait until tests pass" }],
            },
          ],
        },
      );
      const deadline = Date.now() + 1_000;
      while (!openedId && Date.now() < deadline) await Bun.sleep(10);
      expect(openedId).toBeDefined();
      const stored = await stateStore.getUserQuestion(openedId!);
      expect(stored?.workspaceId).toBe("ws-q-1");
      expect(stored?.runId).toBeUndefined();
      expect(stored?.questions[0]!.options[0]!.label).toBe("Yes (Recommended)");

      await stateStore.answerUserQuestion(stored!.id, {
        answers: parseUserQuestionAnswers(stored!.questions, { Release: "Yes (Recommended)" }),
        answeredAt: new Date().toISOString(),
      });
      const result = (await pending) as { status: string; answers: Array<{ text: string }> };
      expect(result.status).toBe("answered");
      expect(result.answers[0]!.text).toBe("Yes (Recommended)");
    } finally {
      stateStore.close();
    }
  });
});
