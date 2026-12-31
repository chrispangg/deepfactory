import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  AutomationDispatcher,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  createControlPlaneHandler,
  GitHubCodeForgeAdapter,
  handleGitHubPrCommentTrigger,
  parseAgentMentionCommand,
  DEEPFACTORY_COMMENT_ACK_MARKER,
  stripTeamsMentions,
  verifyAndHandleSlackWebhook,
  verifyAndNormalizeGitHubWebhook,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

const tempDirs: string[] = [];
function makeTempDir(prefix = "deepfactory-interactive-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function signGitHub(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function signSlack(secret: string, timestamp: string, body: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

function signTeamsBase64Secret(base64Secret: string, body: string): string {
  const digest = createHmac("sha256", Buffer.from(base64Secret, "base64"))
    .update(Buffer.from(body, "utf8"))
    .digest("base64");
  return `HMAC ${digest}`;
}

function createTestEnv(options?: {
  env?: Record<string, string>;
  factoryPatch?: (f: CompiledFactory) => CompiledFactory;
  githubFetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  githubCommentRoles?: string;
}) {
  const dir = makeTempDir();
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const factory = options?.factoryPatch ? options.factoryPatch(compiled.factory) : compiled.factory;

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({
    env: {
      GITHUB_WEBHOOK_SECRET: "gh-webhook-secret",
      SLACK_SIGNING_SECRET: "slack-signing-secret",
      TEAMS_WEBHOOK_SECRET: Buffer.from("teams-raw-key-bytes-32bytes-long!").toString("base64"),
      GITHUB_TOKEN: "ghp_test_token",
      ...(options?.env ?? {}),
    },
  });
  const harnesses = { mock: new MockHarnessAdapter() };
  const githubForge = new GitHubCodeForgeAdapter({
    secretProvider,
    ...(options?.githubFetch ? { fetchImpl: options.githubFetch } : {}),
  });

  const runEngine = new CloudAgentRunEngine({
    factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    codeForges: { github: githubForge },
    forceHarnessType: "mock",
  });

  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    codeForges: { github: githubForge },
    runEngine,
    forceHarnessType: "mock",
  });

  const handler = createControlPlaneHandler({
    factory,
    stateStore,
    orchestrator,
    runEngine,
    codeForges: { github: githubForge },
    secretProvider,
    ...(options?.githubCommentRoles ? { githubCommentRoles: options.githubCommentRoles } : {}),
  });

  return {
    factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    githubForge,
    runEngine,
    orchestrator,
    handler,
  };
}

describe("Interactive PR Comment Follow-ups, Slack & Teams Triggers, and Run-Mode Automations", () => {
  test("parseAgentMentionCommand detects /deepfactory & @deepfactory on PR comments and ignores bots/non-PR issues", () => {
    // 1. Slash command on PR issue_comment
    const parsedSlash = parseAgentMentionCommand({
      provider: "github",
      event: "comment_created",
      payload: {
        action: "created",
        repository: { full_name: "acme-eng/payments-api", default_branch: "main" },
        issue: { number: 42, pull_request: { url: "https://api.github.com/repos/acme-eng/payments-api/pulls/42" } },
        comment: {
          body: "/deepfactory add retry backoff unit tests",
          user: { login: "alice", type: "User" },
        },
      },
    });
    expect(parsedSlash).not.toBeNull();
    expect(parsedSlash!.owner).toBe("acme-eng");
    expect(parsedSlash!.repo).toBe("payments-api");
    expect(parsedSlash!.prNumber).toBe(42);
    expect(parsedSlash!.author).toBe("alice");
    expect(parsedSlash!.instruction).toBe("add retry backoff unit tests");

    // 2. @mention on pull_request_review_comment
    const parsedReview = parseAgentMentionCommand({
      provider: "github",
      event: "review_comment_created",
      payload: {
        action: "created",
        repository: { full_name: "acme-eng/payments-api" },
        pull_request: { number: 42, base: { ref: "main" }, head: { ref: "feat/retries" } },
        comment: {
          body: "Hey @deepfactory please handle 429 responses here",
          path: "src/client.ts",
          line: 88,
          user: { login: "bob", type: "User" },
        },
      },
    });
    expect(parsedReview).not.toBeNull();
    expect(parsedReview!.event).toBe("review_comment_created");
    expect(parsedReview!.instruction).toBe("please handle 429 responses here");
    expect(parsedReview!.filePath).toBe("src/client.ts");
    expect(parsedReview!.line).toBe(88);
    expect(parsedReview!.headBranch).toBe("feat/retries");

    // 3. Ignores bot accounts & self-acknowledgment markers
    expect(
      parseAgentMentionCommand({
        provider: "github",
        event: "comment_created",
        payload: {
          action: "created",
          repository: { full_name: "acme-eng/payments-api" },
          issue: { number: 42, pull_request: {} },
          comment: {
            body: "/deepfactory loop forever",
            user: { login: "deepfactory[bot]", type: "Bot" },
          },
        },
      }),
    ).toBeNull();

    expect(
      parseAgentMentionCommand({
        provider: "github",
        event: "comment_created",
        payload: {
          action: "created",
          repository: { full_name: "acme-eng/payments-api" },
          issue: { number: 42, pull_request: {} },
          comment: {
            body: `${DEEPFACTORY_COMMENT_ACK_MARKER}\n/deepfactory reply echo`,
            user: { login: "human-pat", type: "User" },
          },
        },
      }),
    ).toBeNull();

    // 4. Ignores regular issue comments (no pull_request) and email addresses
    expect(
      parseAgentMentionCommand({
        provider: "github",
        event: "comment_created",
        payload: {
          action: "created",
          repository: { full_name: "acme-eng/payments-api" },
          issue: { number: 99 },
          comment: {
            body: "/deepfactory fix this issue",
            user: { login: "alice", type: "User" },
          },
        },
      }),
    ).toBeNull();

    expect(
      parseAgentMentionCommand({
        provider: "github",
        event: "comment_created",
        payload: {
          action: "created",
          repository: { full_name: "acme-eng/payments-api" },
          issue: { number: 42, pull_request: {} },
          comment: {
            body: "Contact ops@deepfactory.dev for access",
            user: { login: "alice", type: "User" },
          },
        },
      }),
    ).toBeNull();
  });

  test("POST /webhooks/github launches run on /deepfactory PR comment, resumes same run on follow-up review comment, and posts PR replies", async () => {
    const postedComments: Array<{ url: string; method: string; body: { body: string } }> = [];
    const env = createTestEnv({
      githubFetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? (JSON.parse(String(init.body)) as { body: string }) : { body: "" };
        postedComments.push({ url, method, body });
        return new Response(
          JSON.stringify({ html_url: `https://github.com/acme-eng/payments-api/pull/77#issuecomment-${postedComments.length}` }),
          { status: 201 },
        );
      },
    });

    try {
      // First comment: /deepfactory on PR #77 -> creates a new Cloud Agent Run
      const comment1 = JSON.stringify({
        action: "created",
        repository: { full_name: "acme-eng/payments-api", default_branch: "main" },
        issue: {
          number: 77,
          pull_request: { url: "https://api.github.com/repos/acme-eng/payments-api/pulls/77" },
        },
        comment: {
          body: "/deepfactory tighten webhook signature validation",
          author_association: "MEMBER",
          user: { login: "alice", type: "User" },
        },
      });

      const res1 = await env.handler(
        new Request("http://127.0.0.1/webhooks/github", {
          method: "POST",
          headers: {
            "x-github-event": "issue_comment",
            "x-github-delivery": "gh-pr-77-c1",
            "x-hub-signature-256": signGitHub("gh-webhook-secret", comment1),
          },
          body: comment1,
        }),
      );
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as {
        ok: boolean;
        action: string;
        runId: string;
        externalRef: string;
        replyPosted: boolean;
      };
      expect(body1.ok).toBe(true);
      expect(body1.action).toBe("created");
      expect(body1.externalRef).toBe("github:acme-eng/payments-api#77");
      expect(body1.replyPosted).toBe(true);

      const createdRun = await env.stateStore.getRun(body1.runId);
      expect(createdRun).not.toBeNull();
      expect(createdRun!.triggerSource).toBe("github:pr_comment");
      expect(createdRun!.repoSpec?.owner).toBe("acme-eng");
      expect(createdRun!.repoSpec?.name).toBe("payments-api");
      expect(createdRun!.repoSpec?.autoCreatePr).toBe(false);

      // Verify PR reply was posted via mocked fetch
      expect(postedComments).toHaveLength(1);
      expect(postedComments[0]!.url).toBe(
        "https://api.github.com/repos/acme-eng/payments-api/issues/77/comments",
      );
      expect(postedComments[0]!.method).toBe("POST");
      expect(postedComments[0]!.body.body).toContain(body1.runId);
      expect(postedComments[0]!.body.body).toContain(DEEPFACTORY_COMMENT_ACK_MARKER);

      // Verify webhook normalization for pull_request_review_comment directly too
      const comment2 = JSON.stringify({
        action: "created",
        repository: { full_name: "acme-eng/payments-api" },
        pull_request: {
          number: 77,
          base: { ref: "main" },
          head: { ref: "feat/webhook-hardening" },
        },
        comment: {
          body: "@deepfactory also cover empty signature header",
          path: "src/webhook.ts",
          line: 42,
          author_association: "COLLABORATOR",
          user: { login: "bob", type: "User" },
        },
      });

      const normalizedCheck = await verifyAndNormalizeGitHubWebhook({
        factoryName: env.factory.name,
        req: {
          method: "POST",
          path: "/webhooks/github",
          headers: {
            "x-github-event": "pull_request_review_comment",
            "x-github-delivery": "gh-pr-77-norm-check",
            "x-hub-signature-256": signGitHub("gh-webhook-secret", comment2),
          },
          rawBody: new TextEncoder().encode(comment2),
        },
        secretProvider: env.secretProvider,
        stateStore: env.stateStore,
      });
      expect(normalizedCheck.ok).toBe(true);
      if (normalizedCheck.ok) {
        expect(normalizedCheck.event.event).toBe("review_comment_created");
        expect(normalizedCheck.event.payload.prNumber).toBe(77);
        expect(normalizedCheck.event.payload.commentBody).toBe(
          "@deepfactory also cover empty signature header",
        );
        expect(normalizedCheck.event.payload.commentAuthor).toBe("bob");
        expect(normalizedCheck.event.payload.isPullRequest).toBe(true);
      }

      // Second comment on PR #77 via HTTP webhook -> triggers submitFollowUp on the EXACT same run
      const res2 = await env.handler(
        new Request("http://127.0.0.1/webhooks/github", {
          method: "POST",
          headers: {
            "x-github-event": "pull_request_review_comment",
            "x-github-delivery": "gh-pr-77-c2",
            "x-hub-signature-256": signGitHub("gh-webhook-secret", comment2),
          },
          body: comment2,
        }),
      );
      expect(res2.status).toBe(200);
      const body2 = (await res2.json()) as {
        ok: boolean;
        action: string;
        runId: string;
        replyPosted: boolean;
      };
      expect(body2.ok).toBe(true);
      expect(body2.action).toBe("followup");
      expect(body2.runId).toBe(body1.runId);
      expect(body2.replyPosted).toBe(true);

      const messages = await env.stateStore.listRunMessages(body1.runId);
      expect(messages).toHaveLength(2);
      expect(messages[0]!.content).toBe("tighten webhook signature validation");
      expect(messages[0]!.author).toBe("alice");
      expect(messages[1]!.content).toContain("src/webhook.ts:42");
      expect(messages[1]!.content).toContain("also cover empty signature header");
      expect(messages[1]!.author).toBe("bob");

      expect(postedComments).toHaveLength(2);
      expect(postedComments[1]!.body.body).toContain("follow-up");
      expect(postedComments[1]!.body.body).toContain(body1.runId);

      // Fallback correlation via gitOutcome.prNumber + repo (when run was created without externalRef)
      const { run: prRun } = await env.runEngine.enqueueRun(
        {
          prompt: "Open PR #88",
          repo: { codeForge: "github", owner: "acme-eng", name: "storefront", autoCreatePr: true },
        },
        { deferWake: true },
      );
      await env.stateStore.updateRun(prRun.id, {
        status: "succeeded",
        gitOutcome: {
          filesChanged: 1,
          insertions: 10,
          deletions: 0,
          prNumber: 88,
          prUrl: "https://github.com/acme-eng/storefront/pull/88",
        },
      });

      const pr88Cmd = parseAgentMentionCommand({
        provider: "github",
        event: "comment_created",
        payload: {
          action: "created",
          repository: { full_name: "acme-eng/storefront" },
          issue: { number: 88, pull_request: {} },
          comment: { body: "/deepfactory fix lint warning", user: { login: "carol", type: "User" } },
        },
      })!;

      // Passing a forge with missing token must remain non-fatal
      const noTokenForge = new GitHubCodeForgeAdapter({
        secretProvider: new EnvSecretProvider({ env: {} }),
      });
      const pr88Result = await handleGitHubPrCommentTrigger({
        command: pr88Cmd,
        stateStore: env.stateStore,
        runEngine: env.runEngine,
        codeForge: noTokenForge,
      });
      expect(pr88Result.action).toBe("followup");
      expect(pr88Result.runId).toBe(prRun.id);
      expect(pr88Result.replyPosted).toBe(false);
    } finally {
      env.stateStore.close();
    }
  });

  test("POST /webhooks/slack verifies signature & replay window, answers url_verification, runs slash commands, and correlates app_mention threads", async () => {
    const env = createTestEnv();
    const secret = "slack-signing-secret";
    const nowSec = String(Math.floor(Date.now() / 1000));

    try {
      // 1. Invalid signature -> 401
      const challengeBody = JSON.stringify({
        type: "url_verification",
        challenge: "challenge-token-abc",
      });
      const badSigRes = await env.handler(
        new Request("http://127.0.0.1/webhooks/slack", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": nowSec,
            "x-slack-signature": "v0=deadbeef",
          },
          body: challengeBody,
        }),
      );
      expect(badSigRes.status).toBe(401);

      // 2. Timestamp outside 5-minute replay window -> 401
      const staleTs = String(Math.floor(Date.now() / 1000) - 600);
      const staleCheck = await verifyAndHandleSlackWebhook({
        factoryName: env.factory.name,
        req: {
          method: "POST",
          path: "/webhooks/slack",
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": staleTs,
            "x-slack-signature": signSlack(secret, staleTs, challengeBody),
          },
          rawBody: new TextEncoder().encode(challengeBody),
        },
        secretProvider: env.secretProvider,
        stateStore: env.stateStore,
        runEngine: env.runEngine,
      });
      expect(staleCheck.ok).toBe(false);
      if (!staleCheck.ok) expect(staleCheck.status).toBe(401);

      // 3. Valid url_verification -> returns { challenge }
      const verifyRes = await env.handler(
        new Request("http://127.0.0.1/webhooks/slack", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": nowSec,
            "x-slack-signature": signSlack(secret, nowSec, challengeBody),
          },
          body: challengeBody,
        }),
      );
      expect(verifyRes.status).toBe(200);
      expect(await verifyRes.json()).toEqual({ challenge: "challenge-token-abc" });

      // 4. Slash command (/deepfactory with --repo and --worker)
      const slashForm = new URLSearchParams({
        command: "/deepfactory",
        text: "--repo acme-eng/payments-api --worker implementer Fix idempotency key bug",
        channel_id: "C01ENG",
        user_name: "diana",
        trigger_id: "trig-1001",
      }).toString();

      const slashRes = await env.handler(
        new Request("http://127.0.0.1/webhooks/slack", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-slack-request-timestamp": nowSec,
            "x-slack-signature": signSlack(secret, nowSec, slashForm),
          },
          body: slashForm,
        }),
      );
      expect(slashRes.status).toBe(200);
      const slashBody = (await slashRes.json()) as {
        response_type: string;
        text: string;
        action: string;
        runId: string;
      };
      expect(slashBody.response_type).toBe("in_channel");
      expect(slashBody.action).toBe("created");
      expect(slashBody.text).toContain(slashBody.runId);

      const slashRun = await env.stateStore.getRun(slashBody.runId);
      expect(slashRun).not.toBeNull();
      expect(slashRun!.workerName).toBe("implementer");
      expect(slashRun!.triggerSource).toBe("slack:slash_command");
      expect(slashRun!.repoSpec?.owner).toBe("acme-eng");
      expect(slashRun!.repoSpec?.name).toBe("payments-api");
      const slashMsgs = await env.stateStore.listRunMessages(slashBody.runId);
      expect(slashMsgs[0]!.content).toBe("Fix idempotency key bug");
      expect(slashMsgs[0]!.author).toBe("diana");

      // 5. Events API app_mention -> creates run correlated to slack:<channel>:<thread_ts>
      const typoForm = new URLSearchParams({ text: "--worker implementor Fix it", user_name: "diana" }).toString();
      const typoRes = await env.handler(
        new Request("http://127.0.0.1/webhooks/slack", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-slack-request-timestamp": nowSec,
            "x-slack-signature": signSlack(secret, nowSec, typoForm),
          },
          body: typoForm,
        }),
      );
      expect(typoRes.status).toBe(200);
      expect(((await typoRes.json()) as { text: string }).text).toContain("'implementor' isn't in this factory");

      const mention1 = JSON.stringify({
        type: "event_callback",
        event_id: "Ev001",
        event: {
          type: "app_mention",
          user: "U99ALICE",
          channel: "C01ENG",
          ts: "1700000001.000100",
          text: "<@U00BOT> Audit retry logic in checkout",
        },
      });
      const mentionRes1 = await env.handler(
        new Request("http://127.0.0.1/webhooks/slack", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": nowSec,
            "x-slack-signature": signSlack(secret, nowSec, mention1),
          },
          body: mention1,
        }),
      );
      expect(mentionRes1.status).toBe(200);
      const mentionBody1 = (await mentionRes1.json()) as {
        ok: boolean;
        action: string;
        runId: string;
        externalRef: string;
      };
      expect(mentionBody1.ok).toBe(true);
      expect(mentionBody1.action).toBe("created");
      expect(mentionBody1.externalRef).toBe("slack:C01ENG:1700000001.000100");

      // 6. Second app_mention reply in the same thread -> calls submitFollowUp on the same run
      const mention2 = JSON.stringify({
        type: "event_callback",
        event_id: "Ev002",
        event: {
          type: "app_mention",
          user: "U99BOB",
          channel: "C01ENG",
          ts: "1700000099.000200",
          thread_ts: "1700000001.000100",
          text: "<@U00BOT> Also add regression tests for timeouts",
        },
      });
      const mentionRes2 = await env.handler(
        new Request("http://127.0.0.1/webhooks/slack", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": nowSec,
            "x-slack-signature": signSlack(secret, nowSec, mention2),
          },
          body: mention2,
        }),
      );
      expect(mentionRes2.status).toBe(200);
      const mentionBody2 = (await mentionRes2.json()) as {
        ok: boolean;
        action: string;
        runId: string;
      };
      expect(mentionBody2.ok).toBe(true);
      expect(mentionBody2.action).toBe("followup");
      expect(mentionBody2.runId).toBe(mentionBody1.runId);

      const threadMsgs = await env.stateStore.listRunMessages(mentionBody1.runId);
      expect(threadMsgs).toHaveLength(2);
      expect(threadMsgs[0]!.content).toBe("Audit retry logic in checkout");
      expect(threadMsgs[1]!.content).toBe("Also add regression tests for timeouts");
    } finally {
      env.stateStore.close();
    }
  });

  test("POST /webhooks/teams verifies HMAC, strips <at> mention, launches run, correlates conversation follow-up, and returns Adaptive Card", async () => {
    const base64Secret = Buffer.from("teams-raw-key-bytes-32bytes-long!").toString("base64");
    const env = createTestEnv({
      env: { TEAMS_WEBHOOK_SECRET: base64Secret },
    });

    expect(stripTeamsMentions("<at>DeepFactory</at>&nbsp;Fix the&nbsp;checkout flow")).toBe(
      "Fix the checkout flow",
    );

    try {
      const msg1 = JSON.stringify({
        id: "teams-msg-1",
        text: "<at>DeepFactory</at> --repo acme-eng/storefront Investigate 500 error on /checkout",
        from: { id: "user-1", name: "Eve" },
        conversation: { id: "19:thread-xyz@thread.tacv2" },
      });

      // 1. Invalid HMAC -> 401
      const badRes = await env.handler(
        new Request("http://127.0.0.1/webhooks/teams", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "HMAC invalidbase64==",
          },
          body: msg1,
        }),
      );
      expect(badRes.status).toBe(401);

      // 2. Valid HMAC -> launches Cloud Agent Run & returns Teams Adaptive Card
      const res1 = await env.handler(
        new Request("http://127.0.0.1/webhooks/teams", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: signTeamsBase64Secret(base64Secret, msg1),
          },
          body: msg1,
        }),
      );
      expect(res1.status).toBe(200);
      const card1 = (await res1.json()) as {
        type: string;
        text: string;
        action: string;
        runId: string;
        externalRef: string;
        attachments: Array<{
          contentType: string;
          content: { type: string; body: Array<{ facts?: Array<{ title: string; value: string }> }> };
        }>;
      };
      expect(card1.type).toBe("message");
      expect(card1.action).toBe("created");
      expect(card1.externalRef).toBe("teams:19:thread-xyz@thread.tacv2");
      expect(card1.attachments[0]!.contentType).toBe("application/vnd.microsoft.card.adaptive");
      expect(card1.attachments[0]!.content.type).toBe("AdaptiveCard");
      const facts1 = card1.attachments[0]!.content.body.find((b) => b.facts)?.facts ?? [];
      expect(facts1.find((f) => f.title === "Run ID")?.value).toBe(card1.runId);

      const createdRun = await env.stateStore.getRun(card1.runId);
      expect(createdRun).not.toBeNull();
      expect(createdRun!.triggerSource).toBe("teams:webhook");
      expect(createdRun!.repoSpec?.owner).toBe("acme-eng");
      expect(createdRun!.repoSpec?.name).toBe("storefront");

      // 3. Follow-up message in the same conversation -> submits follow-up to exact same run
      const msg2 = JSON.stringify({
        id: "teams-msg-2",
        text: "<at>DeepFactory</at> Please also add a test covering null shipping address",
        from: { id: "user-2", name: "Frank" },
        conversation: { id: "19:thread-xyz@thread.tacv2" },
      });
      const res2 = await env.handler(
        new Request("http://127.0.0.1/webhooks/teams", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: signTeamsBase64Secret(base64Secret, msg2),
          },
          body: msg2,
        }),
      );
      expect(res2.status).toBe(200);
      const card2 = (await res2.json()) as { action: string; runId: string; text: string };
      expect(card2.action).toBe("followup");
      expect(card2.runId).toBe(card1.runId);
      expect(card2.text).toContain(card1.runId);

      const msgs = await env.stateStore.listRunMessages(card1.runId);
      expect(msgs).toHaveLength(2);
      expect(msgs[0]!.content).toBe("Investigate 500 error on /checkout");
      expect(msgs[1]!.content).toBe("Please also add a test covering null shipping address");
    } finally {
      env.stateStore.close();
    }
  });

  test("AutomationDispatcher x-mode: run launches standalone Cloud Agent Run directly from webhook trigger", async () => {
    const env = createTestEnv({
      factoryPatch: (f) => ({
        ...f,
        automations: {
          ...f.automations,
          "auto-pr-fixer": {
            name: "auto-pr-fixer",
            displayName: "Auto PR Fixer",
            enabled: true,
            prompt: "Investigate and fix the issue automatically.",
            target: {
              kind: "worker",
              worker: "implementer",
              execution: f.workers.implementer!.execution,
              runner: f.workers.implementer!.runner,
              secrets: f.workers.implementer!.secrets,
              mcpServers: f.workers.implementer!.mcpServers,
              requiredRepos: [
                {
                  codeForge: "github",
                  owner: "acme-eng",
                  name: "fallback-repo",
                  deferred: false,
                },
              ],
            },
            triggers: [
              {
                provider: "github",
                event: "issue_labeled",
                filter: { labels: { in: ["auto-run"] } },
              },
            ],
            extensions: {
              "x-mode": "run",
              "x-auto-pr": true,
            },
          },
        },
      }),
    });

    try {
      // 1. Dispatch via AutomationDispatcher with runSync: false (verifies repo hydration + x-auto-pr without cloning remote GitHub)
      const dispatcher = new AutomationDispatcher({
        getFactory: () => env.factory,
        orchestrator: env.orchestrator,
        runEngine: env.runEngine,
        runSync: false,
      });

      const results = await dispatcher.dispatch({
        provider: "github",
        event: "issue_labeled",
        deliveryId: "gh-run-mode-1",
        payload: {
          repo: "acme-eng/payments-api",
          repository: { full_name: "acme-eng/payments-api", default_branch: "main" },
          labels: ["auto-run"],
          issue: { number: 301, title: "Fix timeout in worker pool" },
        },
      });

      expect(results).toHaveLength(1);
      expect(results[0]!.automationName).toBe("auto-pr-fixer");
      expect(results[0]!.mode).toBe("run");
      expect(results[0]!.task).toBeUndefined();
      expect(results[0]!.run).toBeDefined();

      const dispatchedRun = results[0]!.run!;
      expect(dispatchedRun.blueprintRunId).toBeUndefined();
      expect(dispatchedRun.workerName).toBe("implementer");
      expect(dispatchedRun.triggerSource).toBe("automation:auto-pr-fixer:github:issue_labeled");
      expect(dispatchedRun.externalRef).toBe("github:acme-eng/payments-api#301");
      expect(dispatchedRun.repoSpec?.owner).toBe("acme-eng");
      expect(dispatchedRun.repoSpec?.name).toBe("payments-api");
      expect(dispatchedRun.repoSpec?.autoCreatePr).toBe(true);

      // Confirm NO Blueprint task was created
      expect(await env.stateStore.listBlueprintRuns(10)).toHaveLength(0);

      // 2. Fallback to worker requiredRepos when payload omits repository info
      const fallbackResults = await dispatcher.dispatch({
        provider: "github",
        event: "issue_labeled",
        deliveryId: "gh-run-mode-2",
        payload: {
          labels: ["auto-run"],
          issue: { number: 302, title: "Fallback repo check" },
        },
      });
      expect(fallbackResults).toHaveLength(1);
      expect(fallbackResults[0]!.run?.repoSpec?.owner).toBe("acme-eng");
      expect(fallbackResults[0]!.run?.repoSpec?.name).toBe("fallback-repo");
      expect(fallbackResults[0]!.run?.repoSpec?.autoCreatePr).toBe(true);

      // 3. End-to-end synchronous execution of x-mode: run without repo (executes via mock harness through POST /webhooks/github)
      const syncEnv = createTestEnv({
        factoryPatch: (f) => ({
          ...f,
          automations: {
            "triage-run": {
              name: "triage-run",
              displayName: "Triage Run",
              enabled: true,
              prompt: "Summarize incoming issue.",
              target: {
                kind: "worker",
                worker: "implementer",
                execution: f.workers.implementer!.execution,
                runner: f.workers.implementer!.runner,
                secrets: [],
                mcpServers: {},
                requiredRepos: [],
              },
              triggers: [
                {
                  provider: "github",
                  event: "issue_opened",
                },
              ],
              extensions: {
                mode: "run",
              },
            },
          },
        }),
      });
      try {
        const ghIssueOpened = JSON.stringify({
          action: "opened",
          issue: { number: 55, title: "Investigate alert spike" },
        });
        const webhookRes = await syncEnv.handler(
          new Request("http://127.0.0.1/webhooks/github", {
            method: "POST",
            headers: {
              "x-github-event": "issues",
              "x-github-delivery": "gh-sync-run-55",
              "x-hub-signature-256": signGitHub("gh-webhook-secret", ghIssueOpened),
            },
            body: ghIssueOpened,
          }),
        );
        expect(webhookRes.status).toBe(200);
        const webhookBody = (await webhookRes.json()) as {
          dispatched: Array<{ automation: string; mode: string; runId: string; status: string }>;
        };
        expect(webhookBody.dispatched).toHaveLength(1);
        expect(webhookBody.dispatched[0]!.automation).toBe("triage-run");
        expect(webhookBody.dispatched[0]!.mode).toBe("run");
        expect(webhookBody.dispatched[0]!.status).toBe("succeeded");
        expect(await syncEnv.stateStore.listBlueprintRuns(10)).toHaveLength(0);
      } finally {
        syncEnv.stateStore.close();
      }
    } finally {
      env.stateStore.close();
    }
  });
});

describe("whose GitHub comments start agents", () => {
  const onComment = (f: CompiledFactory): CompiledFactory => ({
    ...f,
    automations: {
      answer: {
        ...Object.values(f.automations)[0]!,
        name: "answer",
        triggers: ["comment_created", "review_comment_created", "pull_request_review"].map((event) => ({
          provider: "github",
          event,
        })) as never,
        extensions: { "x-mode": "run" },
      },
    },
  });
  const comment = { body: "/deepfactory add tests", user: { login: "someone", type: "User" } };
  const events: Array<[string, (association?: string) => Record<string, unknown>]> = [
    [
      "issue_comment",
      (author_association) => ({
        action: "created",
        issue: { number: 5, title: "PR", pull_request: {} },
        comment: { ...comment, author_association },
      }),
    ],
    [
      "pull_request_review_comment",
      (author_association) => ({
        action: "created",
        pull_request: { number: 5, author_association: "OWNER" },
        comment: { ...comment, author_association },
      }),
    ],
    [
      "pull_request_review",
      (author_association) => ({
        action: "submitted",
        pull_request: { number: 5, author_association: "OWNER" },
        review: { ...comment, author_association },
      }),
    ],
  ];

  async function deliver(
    env: ReturnType<typeof createTestEnv>,
    event: string,
    payload: Record<string, unknown>,
  ) {
    const body = JSON.stringify({ repository: { full_name: "acme-eng/app" }, ...payload });
    const res = await env.handler(
      new Request("http://127.0.0.1/webhooks/github", {
        method: "POST",
        headers: {
          "x-github-event": event,
          "x-github-delivery": crypto.randomUUID(),
          "x-hub-signature-256": signGitHub("gh-webhook-secret", body),
        },
        body,
      }),
    );
    expect(res.status).toBe(200);
    return {
      body: (await res.json()) as { ignored?: string },
      runs: await env.stateStore.listRuns({ limit: 100 }),
    };
  }

  function createEnv(githubCommentRoles?: string) {
    const env = createTestEnv({
      factoryPatch: onComment,
      githubFetch: async () => Response.json({}, { status: 201 }),
      ...(githubCommentRoles ? { githubCommentRoles } : {}),
    });
    // Whether a run starts is all that matters here. Going on would clone from GitHub.
    env.sandboxProvider.allocate = async () => {
      throw new Error("no sandbox in this test");
    };
    return env;
  }

  for (const [event, payload] of events) {
    test(`${event}: only owners, members and collaborators do by default`, async () => {
      const env = createEnv();
      try {
        for (const role of [
          "NONE",
          "CONTRIBUTOR",
          "FIRST_TIMER",
          "FIRST_TIME_CONTRIBUTOR",
          "MANNEQUIN",
          "owner ",
          undefined,
        ]) {
          const { body, runs } = await deliver(env, event, payload(role));
          expect(runs).toEqual([]);
          expect(body.ignored).toContain("OWNER, MEMBER, COLLABORATOR");
        }
        let started = 0;
        for (const role of ["OWNER", "MEMBER", "COLLABORATOR"]) {
          const { body, runs } = await deliver(env, event, payload(role));
          expect(body.ignored).toBeUndefined();
          expect(runs.length).toBeGreaterThan(started);
          started = runs.length;
        }
      } finally {
        env.stateStore.close();
      }
    });
  }

  test("the server's owner can let contributors in", async () => {
    const env = createEnv("OWNER, contributor");
    const [event, payload] = events[0]!;
    try {
      expect((await deliver(env, event, payload("MEMBER"))).runs).toEqual([]);
      expect((await deliver(env, event, payload("CONTRIBUTOR"))).runs.length).toBeGreaterThan(0);
    } finally {
      env.stateStore.close();
    }
  });

  test("a role that GitHub doesn't have stops the server from starting", () => {
    expect(() => createTestEnv({ githubCommentRoles: "OWNER,ADMIN" })).toThrow("'ADMIN'");
  });
});
