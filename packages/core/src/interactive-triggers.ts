import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  CodeForgeAdapter,
  IncomingHttpRequest,
  NormalizedTriggerEvent,
  RunMessageRecord,
  RunRecord,
  RunRepoSpec,
  SecretProvider,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import { BOT_LOGINS, COMMENT_ACK_MARKERS, MENTION_PATTERN } from "@deepagentsdk/factory-protocol";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";

export const DEEPFACTORY_COMMENT_ACK_MARKER = "<!-- deepfactory:ack -->";

const BOT_LOGIN_SET = new Set(BOT_LOGINS);
const LINE_START_MENTION = new RegExp(`(?:^|\\r?\\n)[ \\t]*${MENTION_PATTERN}(?=$|[\\s,:;-])[ \\t,:;-]*([\\s\\S]*)`, "i");
const INLINE_MENTION = new RegExp(`(?:^|\\s)${MENTION_PATTERN}(?=$|[\\s,:;-])[ \\t,:;-]+([\\s\\S]*)`, "i");
const DEFAULT_SLACK_MAX_SKEW_SEC = 5 * 60;

function getHeader(headers: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseOwnerRepo(fullName: string | undefined): { owner: string; name: string } | null {
  if (!fullName) return null;
  const trimmed = fullName.trim().replace(/^\/+|\/+$/g, "");
  const parts = trimmed.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: parts[0], name: parts[1] };
}

function isBotComment(author: string, userType: string | undefined, body: string): boolean {
  if (COMMENT_ACK_MARKERS.some((marker) => body.includes(marker))) return true;
  if (userType && userType.toLowerCase() === "bot") return true;
  const lower = author.trim().toLowerCase();
  if (!lower) return false;
  if (lower.endsWith("[bot]") || BOT_LOGIN_SET.has(lower)) return true;
  return false;
}

/**
 * Extracts the instruction text after `/deepfactory` or `@deepfactory` while
 * avoiding false positives on email addresses (e.g. `ops@deepfactory.dev`).
 */
function extractMentionInstruction(body: string): string | null {
  // Prefer a directive at the start of a line; otherwise match an inline mention at a word boundary
  const lineStartMatch = body.match(LINE_START_MENTION);
  if (lineStartMatch) {
    const instruction = lineStartMatch[1]?.trim() ?? "";
    return instruction.length > 0 ? instruction : null;
  }

  const inlineMatch = body.match(INLINE_MENTION);
  if (inlineMatch) {
    const instruction = inlineMatch[1]?.trim() ?? "";
    return instruction.length > 0 ? instruction : null;
  }

  return null;
}

// ---------------------------------------------------------------------------
// 1. GitHub PR Comment Directive Parser & Interactive Handler
// ---------------------------------------------------------------------------

export interface ParsedAgentMentionCommand {
  provider: "github";
  event: "comment_created" | "review_comment_created";
  owner: string;
  repo: string;
  repoFullName: string;
  prNumber: number;
  author: string;
  instruction: string;
  baseBranch?: string;
  headBranch?: string;
  filePath?: string;
  line?: number;
  commentUrl?: string;
  rawBody: string;
}

/**
 * Detects `/deepfactory <instruction>` or `@deepfactory <instruction>` inside
 * GitHub `issue_comment` (PR comments) and `pull_request_review_comment` webhooks.
 * Ignores bot self-comments and non-PR issue comments to prevent infinite loops.
 */
export function parseAgentMentionCommand(
  input:
    | NormalizedTriggerEvent
    | { event?: string; payload: Record<string, unknown> }
    | Record<string, unknown>,
): ParsedAgentMentionCommand | null {
  let eventName: string | undefined;
  let payload: Record<string, unknown>;

  if (
    "payload" in input &&
    typeof input.payload === "object" &&
    input.payload !== null &&
    !Array.isArray(input.payload)
  ) {
    eventName = typeof input.event === "string" ? input.event : undefined;
    payload = input.payload as Record<string, unknown>;
  } else {
    payload = input as Record<string, unknown>;
    eventName =
      payload.pull_request && !payload.issue
        ? "review_comment_created"
        : "comment_created";
  }

  // Only react to newly created comments (ignore edits/deletions)
  if (typeof payload.action === "string" && payload.action !== "created") {
    return null;
  }

  const normalizedEvent: "comment_created" | "review_comment_created" | null =
    eventName === "review_comment_created" || eventName === "pull_request_review_comment"
      ? "review_comment_created"
      : eventName === "comment_created" || eventName === "issue_comment"
        ? "comment_created"
        : null;

  if (!normalizedEvent) return null;

  const issue = payload.issue as
    | { number?: number; pull_request?: unknown }
    | undefined;
  const pr = payload.pull_request as
    | { number?: number; base?: { ref?: string }; head?: { ref?: string } }
    | undefined;
  const comment = payload.comment as
    | {
        body?: string;
        html_url?: string;
        path?: string;
        line?: number;
        original_line?: number;
        user?: { login?: string; type?: string };
      }
    | undefined;
  const repository = payload.repository as
    | { full_name?: string; name?: string; owner?: { login?: string }; default_branch?: string }
    | undefined;

  // Ensure `issue_comment` belongs to a Pull Request, not a regular issue
  const isPullRequest =
    normalizedEvent === "review_comment_created" ||
    payload.isPullRequest === true ||
    Boolean(issue?.pull_request) ||
    Boolean(pr);

  if (!isPullRequest) return null;

  const prNumber =
    typeof payload.prNumber === "number"
      ? payload.prNumber
      : normalizedEvent === "review_comment_created"
        ? pr?.number
        : issue?.number ?? pr?.number;

  if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) {
    return null;
  }

  const rawBody =
    typeof payload.commentBody === "string"
      ? payload.commentBody
      : typeof comment?.body === "string"
        ? comment.body
        : "";
  if (!rawBody.trim()) return null;

  const author =
    typeof payload.commentAuthor === "string"
      ? payload.commentAuthor
      : typeof comment?.user?.login === "string"
        ? comment.user.login
        : typeof (payload.sender as { login?: string } | undefined)?.login === "string"
          ? (payload.sender as { login: string }).login
          : "unknown";

  const userType = comment?.user?.type;
  if (isBotComment(author, userType, rawBody)) {
    return null;
  }

  const instruction = extractMentionInstruction(rawBody);
  if (!instruction) return null;

  const parsedRepo =
    parseOwnerRepo(repository?.full_name) ??
    parseOwnerRepo(typeof payload.repo === "string" ? payload.repo : undefined) ??
    (repository?.owner?.login && repository?.name
      ? { owner: repository.owner.login, name: repository.name }
      : null);

  if (!parsedRepo) return null;

  const baseBranch =
    (typeof payload.baseBranch === "string" ? payload.baseBranch : undefined) ??
    pr?.base?.ref ??
    repository?.default_branch;
  const headBranch =
    (typeof payload.headBranch === "string" ? payload.headBranch : undefined) ?? pr?.head?.ref;
  const line = typeof comment?.line === "number" ? comment.line : comment?.original_line;

  return {
    provider: "github",
    event: normalizedEvent,
    owner: parsedRepo.owner,
    repo: parsedRepo.name,
    repoFullName: `${parsedRepo.owner}/${parsedRepo.name}`,
    prNumber,
    author,
    instruction,
    ...(baseBranch ? { baseBranch } : {}),
    ...(headBranch ? { headBranch } : {}),
    ...(comment?.path ? { filePath: comment.path } : {}),
    ...(typeof line === "number" ? { line } : {}),
    ...(comment?.html_url ? { commentUrl: comment.html_url } : {}),
    rawBody,
  };
}

/** What GitHub can say about someone who comments (`author_association`). */
const GITHUB_ROLES = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
];
const DEFAULT_COMMENT_ROLES = "OWNER,MEMBER,COLLABORATOR";

/** Reads `DEEPFACTORY_GITHUB_COMMENT_ROLES`: whose GitHub comments may start agents. */
export function parseGitHubCommentRoles(setting: string | undefined): string[] {
  const roles = (setting?.trim() || DEFAULT_COMMENT_ROLES)
    .split(",")
    .map((role) => role.trim().toUpperCase())
    .filter(Boolean);
  for (const role of roles) {
    if (!GITHUB_ROLES.includes(role)) {
      throw new Error(
        `DEEPFACTORY_GITHUB_COMMENT_ROLES has '${role}', which isn't one of ${GITHUB_ROLES.join(", ")}.`,
      );
    }
  }
  return roles;
}

/** Why a comment or review mustn't start anything, or undefined if it may or the event is neither. */
export function explainIgnoredComment(
  payload: Record<string, unknown>,
  allowedRoles: string[],
): string | undefined {
  const written = (payload.comment ?? payload.review) as { author_association?: unknown } | undefined;
  if (!written) return undefined;
  const role = String(written.author_association);
  if (allowedRoles.includes(role)) return undefined;
  return `GitHub says the author's role is ${role}. Comments start agents only from: ${allowedRoles.join(", ")}.`;
}

export interface HandleGitHubPrCommentOptions {
  command: ParsedAgentMentionCommand;
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  codeForge?: CodeForgeAdapter;
  defaultWorker?: string;
  /** Execute synchronously instead of leaving to RunWorkerPool. Default false. */
  sync?: boolean;
}

export interface InteractiveTriggerResult {
  ok: true;
  action: "created" | "followup";
  runId: string;
  externalRef: string;
  run: RunRecord;
  message: RunMessageRecord;
  replyPosted?: boolean;
  replyUrl?: string;
}

async function findExistingGitHubPrRun(
  stateStore: StateStore,
  command: ParsedAgentMentionCommand,
  externalRef: string,
): Promise<RunRecord | null> {
  const byRef = await stateStore.listRuns({ externalRef, limit: 10 });
  const refMatch = byRef.find((r) => r.status !== "paused_on_gate");
  if (refMatch) return refMatch;

  // Fallback: correlate runs that previously opened this PR via autoCreatePr
  const standalone = await stateStore.listRuns({ standaloneOnly: true, limit: 100 });
  const ownerLower = command.owner.toLowerCase();
  const repoLower = command.repo.toLowerCase();
  const urlNeedle = `/${ownerLower}/${repoLower}/pull/${command.prNumber}`;

  for (const run of standalone) {
    if (run.status === "paused_on_gate") continue;
    if (run.gitOutcome?.prNumber !== command.prNumber) continue;

    const specMatches =
      run.repoSpec?.owner?.toLowerCase() === ownerLower &&
      run.repoSpec?.name?.toLowerCase() === repoLower;
    const urlMatches = run.gitOutcome.prUrl?.toLowerCase().includes(urlNeedle) ?? false;
    if (specMatches || urlMatches) {
      return run;
    }
  }

  return null;
}

function formatPrCommentContent(command: ParsedAgentMentionCommand): string {
  if (command.event === "review_comment_created" && command.filePath) {
    const loc =
      command.line !== undefined ? `${command.filePath}:${command.line}` : command.filePath;
    return `[PR #${command.prNumber} review comment on ${loc}]\n${command.instruction}`;
  }
  return command.instruction;
}

/**
 * Launches a new Cloud Agent Run or submits a follow-up to an existing run
 * correlated with a GitHub PR (`github:<owner>/<repo>#<prNumber>`), and posts
 * a best-effort acknowledgment reply on the PR when `postPullRequestComment` is available.
 */
export async function handleGitHubPrCommentTrigger(
  options: HandleGitHubPrCommentOptions,
): Promise<InteractiveTriggerResult> {
  const { command, stateStore, runEngine, codeForge, defaultWorker, sync = false } = options;
  const externalRef = `github:${command.owner}/${command.repo}#${command.prNumber}`;
  const content = formatPrCommentContent(command);

  const existing = await findExistingGitHubPrRun(stateStore, command, externalRef);
  let action: "created" | "followup";
  let run: RunRecord;
  let message: RunMessageRecord;

  if (existing) {
    const follow = await runEngine.submitFollowUp(
      existing.id,
      { content, author: command.author },
      { deferWake: sync },
    );
    action = "followup";
    run = follow.run;
    message = follow.message;
  } else {
    const created = await runEngine.enqueueRun(
      {
        prompt: content,
        title: `PR #${command.prNumber}: ${command.instruction.slice(0, 60)}`,
        ...(defaultWorker ? { worker: defaultWorker } : {}),
        externalRef,
        triggerSource: "github:pr_comment",
        author: command.author,
        repo: {
          codeForge: "github",
          owner: command.owner,
          name: command.repo,
          baseBranch: command.baseBranch ?? "main",
          workingBranch: command.headBranch ?? `deepfactory/pr-${command.prNumber}`,
          autoCreatePr: false,
        },
      },
      { deferWake: sync },
    );
    action = "created";
    run = created.run;
    message = created.message;
  }

  if (sync) {
    run = await runEngine.executeRun(run.id);
  }

  let replyPosted = false;
  let replyUrl: string | undefined;
  if (codeForge?.postPullRequestComment) {
    const ackLine =
      action === "followup"
        ? `DeepFactory queued a follow-up on Cloud Agent Run \`${run.id}\` for PR #${command.prNumber} (status: \`${run.status}\`).`
        : `DeepFactory started Cloud Agent Run \`${run.id}\` for PR #${command.prNumber} (status: \`${run.status}\`).`;
    try {
      const reply = await codeForge.postPullRequestComment({
        owner: command.owner,
        repo: command.repo,
        prNumber: command.prNumber,
        body: `${DEEPFACTORY_COMMENT_ACK_MARKER}\n${ackLine}`,
      });
      replyPosted = true;
      replyUrl = reply.url;
    } catch {
      // Best-effort acknowledgment; never fail webhook handling if token is absent or GitHub rejects reply
      replyPosted = false;
    }
  }

  return {
    ok: true,
    action,
    runId: run.id,
    externalRef,
    run,
    message,
    replyPosted,
    ...(replyUrl ? { replyUrl } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Shared Chat Argument Parser (--repo owner/name, --worker <name>)
// ---------------------------------------------------------------------------

export interface ParsedChatCommandArgs {
  prompt: string;
  repo?: { owner: string; name: string };
  worker?: string;
  baseBranch?: string;
}

/**
 * Extracts optional `--repo owner/name`, `--worker <name>`, and `--branch <name>` flags
 * from interactive Slack/Teams commands while preserving the remaining prompt text.
 */
export function parseSlashCommandArgs(rawText: string): ParsedChatCommandArgs {
  const tokens = rawText.trim().split(/\s+/).filter(Boolean);
  let repo: { owner: string; name: string } | undefined;
  let worker: string | undefined;
  let baseBranch: string | undefined;
  const remaining: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--repo" && i + 1 < tokens.length) {
      const parsed = parseOwnerRepo(tokens[i + 1]);
      if (parsed) {
        repo = parsed;
        i++;
        continue;
      }
    } else if (token.startsWith("--repo=")) {
      const parsed = parseOwnerRepo(token.slice("--repo=".length));
      if (parsed) {
        repo = parsed;
        continue;
      }
    } else if (token === "--worker" && i + 1 < tokens.length) {
      worker = tokens[++i]!.trim();
      continue;
    } else if (token.startsWith("--worker=")) {
      const val = token.slice("--worker=".length).trim();
      if (val) {
        worker = val;
        continue;
      }
    } else if (token === "--branch" && i + 1 < tokens.length) {
      baseBranch = tokens[++i]!.trim();
      continue;
    } else if (token.startsWith("--branch=")) {
      const val = token.slice("--branch=".length).trim();
      if (val) {
        baseBranch = val;
        continue;
      }
    }

    remaining.push(token);
  }

  return {
    prompt: remaining.join(" ").trim(),
    ...(repo ? { repo } : {}),
    ...(worker ? { worker } : {}),
    ...(baseBranch ? { baseBranch } : {}),
  };
}

function toRunRepoSpec(parsed: ParsedChatCommandArgs): RunRepoSpec | undefined {
  if (!parsed.repo) return undefined;
  return {
    codeForge: "github",
    owner: parsed.repo.owner,
    name: parsed.repo.name,
    baseBranch: parsed.baseBranch ?? "main",
    autoCreatePr: false,
  };
}

// ---------------------------------------------------------------------------
// 3. Slack Webhook Verification & Trigger (Slash Commands + Events API)
// ---------------------------------------------------------------------------

export interface VerifyAndHandleSlackOptions {
  factoryName: string;
  req: IncomingHttpRequest;
  secretProvider: SecretProvider;
  stateStore: StateStore;
  runEngine?: CloudAgentRunEngine;
  secretName?: string;
  /** Timestamp replay window in seconds (default 300 = 5 min). */
  maxTimestampSkewSec?: number;
  /** Optional clock override for deterministic unit tests. */
  nowMs?: () => number;
  defaultWorker?: string;
  sync?: boolean;
}

export type SlackWebhookResult =
  | {
      ok: true;
      status: 200;
      kind: "url_verification" | "slash_command" | "app_mention" | "duplicate" | "ignored";
      action?: "created" | "followup";
      runId?: string;
      externalRef?: string;
      duplicate?: boolean;
      body: Record<string, unknown>;
    }
  | {
      ok: false;
      status: 400 | 401 | 501;
      error: string;
    };

function verifySlackSignature(params: {
  secret: string;
  headers: Record<string, string | undefined>;
  rawText: string;
  maxTimestampSkewSec: number;
  nowMs: number;
}): { ok: true } | { ok: false; error: string } {
  const timestampRaw = getHeader(params.headers, "x-slack-request-timestamp");
  const signature = getHeader(params.headers, "x-slack-signature");

  if (!timestampRaw || !signature) {
    return {
      ok: false,
      error: "Missing X-Slack-Request-Timestamp or X-Slack-Signature header.",
    };
  }

  const timestampSec = Number(timestampRaw);
  if (!Number.isFinite(timestampSec) || timestampSec <= 0) {
    return { ok: false, error: "Malformed X-Slack-Request-Timestamp header." };
  }

  const nowSec = Math.floor(params.nowMs / 1000);
  if (Math.abs(nowSec - timestampSec) > params.maxTimestampSkewSec) {
    return {
      ok: false,
      error: `Slack request timestamp outside allowed ${params.maxTimestampSkewSec}s replay window.`,
    };
  }

  if (!signature.startsWith("v0=")) {
    return { ok: false, error: "Malformed X-Slack-Signature header (expected v0=...)." };
  }

  const baseString = `v0:${timestampRaw}:${params.rawText}`;
  const expected = `v0=${createHmac("sha256", params.secret).update(baseString).digest("hex")}`;
  if (!safeCompareStrings(signature, expected)) {
    return { ok: false, error: "Invalid Slack HMAC-SHA256 signature." };
  }

  return { ok: true };
}

/**
 * Verifies Slack HMAC-SHA256 signature with 5-minute replay protection and handles:
 * - Events API `url_verification` challenge
 * - Slash Commands (`application/x-www-form-urlencoded`: `/deepfactory <prompt> [--repo owner/name] [--worker name]`)
 * - Events API `app_mention` with thread correlation (`slack:<channel>:<thread_ts>`) for automatic follow-ups
 */
export async function verifyAndHandleSlackWebhook(
  options: VerifyAndHandleSlackOptions,
): Promise<SlackWebhookResult> {
  const {
    factoryName,
    req,
    secretProvider,
    stateStore,
    runEngine,
    defaultWorker,
    sync = false,
  } = options;
  const secretName = options.secretName ?? "SLACK_SIGNING_SECRET";
  const maxTimestampSkewSec = options.maxTimestampSkewSec ?? DEFAULT_SLACK_MAX_SKEW_SEC;
  const nowMs = options.nowMs ? options.nowMs() : Date.now();

  let secret: string;
  try {
    const resolved = await secretProvider.resolve([secretName], {
      factoryName,
      purpose: "webhook",
    });
    secret = resolved[secretName]!;
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: `Missing Slack signing secret '${secretName}': ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const rawText = new TextDecoder().decode(req.rawBody);
  const sigCheck = verifySlackSignature({
    secret,
    headers: req.headers,
    rawText,
    maxTimestampSkewSec,
    nowMs,
  });
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.error };
  }

  const contentType = (getHeader(req.headers, "content-type") ?? "").toLowerCase();

  // Case A: Slack Slash Command (application/x-www-form-urlencoded)
  if (contentType.includes("application/x-www-form-urlencoded")) {
    if (!runEngine) {
      return {
        ok: false,
        status: 501,
        error: "CloudAgentRunEngine is not configured on this server.",
      };
    }

    const form = new URLSearchParams(rawText);
    const text = form.get("text") ?? "";
    const channelId = form.get("channel_id")?.trim() || "direct";
    const userName = form.get("user_name")?.trim() || form.get("user_id")?.trim() || "slack-user";
    const triggerId = form.get("trigger_id")?.trim();

    const parsed = parseSlashCommandArgs(text);
    if (!parsed.prompt) {
      return {
        ok: false,
        status: 400,
        error: "Prompt text is required for Slack slash command.",
      };
    }

    if (triggerId) {
      const isFresh = await stateStore.recordWebhookDelivery("slack", `slash:${triggerId}`);
      if (!isFresh) {
        return {
          ok: true,
          status: 200,
          kind: "duplicate",
          duplicate: true,
          body: { ok: true, duplicate: true },
        };
      }
    }

    const externalRef = `slack:${channelId}:${triggerId ?? nowMs}`;
    const created = await runEngine.enqueueRun(
      {
        prompt: parsed.prompt,
        worker: parsed.worker ?? defaultWorker,
        repo: toRunRepoSpec(parsed),
        triggerSource: "slack:slash_command",
        externalRef,
        author: userName,
      },
      { deferWake: sync },
    );

    const finalRun = sync ? await runEngine.executeRun(created.run.id) : created.run;

    return {
      ok: true,
      status: 200,
      kind: "slash_command",
      action: "created",
      runId: finalRun.id,
      externalRef,
      body: {
        response_type: "in_channel",
        text: `Started DeepFactory Cloud Agent Run \`${finalRun.id}\` (status: \`${finalRun.status}\`).`,
        ok: true,
        action: "created",
        runId: finalRun.id,
        status: finalRun.status,
        externalRef,
      },
    };
  }

  // Case B: Slack Events API (application/json)
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Expected JSON object for Slack webhook payload." };
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON Slack webhook payload." };
  }

  if (payload.type === "url_verification") {
    const challenge = typeof payload.challenge === "string" ? payload.challenge : "";
    if (!challenge) {
      return { ok: false, status: 400, error: "Missing 'challenge' in Slack url_verification payload." };
    }
    return {
      ok: true,
      status: 200,
      kind: "url_verification",
      body: { challenge },
    };
  }

  if (payload.type !== "event_callback") {
    return {
      ok: true,
      status: 200,
      kind: "ignored",
      body: { ok: true, ignored: true },
    };
  }

  const eventId = typeof payload.event_id === "string" ? payload.event_id : undefined;
  if (eventId) {
    const isFresh = await stateStore.recordWebhookDelivery("slack", eventId);
    if (!isFresh) {
      return {
        ok: true,
        status: 200,
        kind: "duplicate",
        duplicate: true,
        body: { ok: true, duplicate: true },
      };
    }
  }

  const event = payload.event as
    | {
        type?: string;
        text?: string;
        channel?: string;
        ts?: string;
        thread_ts?: string;
        user?: string;
        bot_id?: string;
        subtype?: string;
      }
    | undefined;

  if (
    !event ||
    event.bot_id ||
    event.subtype === "bot_message" ||
    event.type !== "app_mention"
  ) {
    return {
      ok: true,
      status: 200,
      kind: "ignored",
      body: { ok: true, ignored: true },
    };
  }

  if (!runEngine) {
    return {
      ok: false,
      status: 501,
      error: "CloudAgentRunEngine is not configured on this server.",
    };
  }

  const stripped = (event.text ?? "").replace(/<@[A-Z0-9]+>/gi, " ").trim();
  const parsed = parseSlashCommandArgs(stripped);
  if (!parsed.prompt) {
    return {
      ok: false,
      status: 400,
      error: "Prompt text is required after stripping Slack mention.",
    };
  }

  const channel = event.channel?.trim() || "unknown";
  const threadTs = (event.thread_ts ?? event.ts ?? String(nowMs)).trim();
  const externalRef = `slack:${channel}:${threadTs}`;
  const author = event.user?.trim() || "slack-user";

  const existingRuns = await stateStore.listRuns({ externalRef, limit: 10 });
  const existing = existingRuns.find((r) => r.status !== "paused_on_gate");

  let action: "created" | "followup";
  let run: RunRecord;

  if (existing) {
    const follow = await runEngine.submitFollowUp(
      existing.id,
      { content: parsed.prompt, author },
      { deferWake: sync },
    );
    action = "followup";
    run = sync ? await runEngine.executeRun(follow.run.id) : follow.run;
  } else {
    const created = await runEngine.enqueueRun(
      {
        prompt: parsed.prompt,
        worker: parsed.worker ?? defaultWorker,
        repo: toRunRepoSpec(parsed),
        triggerSource: "slack:app_mention",
        externalRef,
        author,
      },
      { deferWake: sync },
    );
    action = "created";
    run = sync ? await runEngine.executeRun(created.run.id) : created.run;
  }

  return {
    ok: true,
    status: 200,
    kind: "app_mention",
    action,
    runId: run.id,
    externalRef,
    body: {
      ok: true,
      action,
      runId: run.id,
      status: run.status,
      externalRef,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Microsoft Teams Outgoing Webhook Verification & Trigger
// ---------------------------------------------------------------------------

/** Strips `<at>...</at>` Teams bot mentions and normalizes HTML spaces. */
export function stripTeamsMentions(text: string): string {
  return text
    .replace(/<at(?:\s[^>]*)?>[\s\S]*?<\/at>/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface VerifyAndHandleTeamsOptions {
  factoryName: string;
  req: IncomingHttpRequest;
  secretProvider: SecretProvider;
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  secretName?: string;
  defaultWorker?: string;
  sync?: boolean;
}

export type TeamsWebhookResult =
  | {
      ok: true;
      status: 200;
      action?: "created" | "followup";
      runId?: string;
      externalRef?: string;
      duplicate?: boolean;
      body: Record<string, unknown>;
    }
  | {
      ok: false;
      status: 400 | 401;
      error: string;
    };

function verifyTeamsHmac(
  secret: string,
  headers: Record<string, string | undefined>,
  rawBody: Uint8Array,
): { ok: true } | { ok: false; error: string } {
  const authHeader = getHeader(headers, "authorization");
  if (!authHeader) {
    return { ok: false, error: "Missing Authorization: HMAC header." };
  }

  const match = authHeader.match(/^HMAC\s+(.+)$/i);
  if (!match) {
    return { ok: false, error: "Malformed Authorization header (expected 'HMAC <base64>')." };
  }

  const provided = match[1]!.trim();
  // Microsoft Teams Outgoing Webhooks decode the security token as base64 bytes;
  // also accept raw UTF-8 secret key for environments storing plain secrets.
  const expectedBase64Key = createHmac("sha256", Buffer.from(secret, "base64"))
    .update(rawBody)
    .digest("base64");
  const expectedUtf8Key = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(rawBody)
    .digest("base64");

  if (
    safeCompareStrings(provided, expectedBase64Key) ||
    safeCompareStrings(provided, expectedUtf8Key)
  ) {
    return { ok: true };
  }

  return { ok: false, error: "Invalid Microsoft Teams HMAC-SHA256 signature." };
}

function buildTeamsRunResponseCard(params: {
  action: "created" | "followup";
  run: RunRecord;
  externalRef: string;
}): Record<string, unknown> {
  const { action, run, externalRef } = params;
  const heading =
    action === "followup"
      ? "DeepFactory Follow-Up Queued"
      : "DeepFactory Cloud Agent Run Started";
  const text =
    action === "followup"
      ? `Queued follow-up on DeepFactory Cloud Agent Run \`${run.id}\` (status: \`${run.status}\`).`
      : `Started DeepFactory Cloud Agent Run \`${run.id}\` (status: \`${run.status}\`).`;

  return {
    type: "message",
    text,
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: [
            {
              type: "TextBlock",
              text: heading,
              weight: "Bolder",
              size: "Medium",
            },
            {
              type: "FactSet",
              facts: [
                { title: "Run ID", value: run.id },
                { title: "Action", value: action },
                { title: "Status", value: run.status },
                { title: "Conversation", value: externalRef },
              ],
            },
          ],
        },
      },
    ],
    ok: true,
    action,
    runId: run.id,
    status: run.status,
    externalRef,
  };
}

/**
 * Verifies Microsoft Teams Outgoing Webhook HMAC (`Authorization: HMAC <base64>`),
 * strips `<at>...</at>` mentions, correlates conversations via `teams:<conversationId>`
 * to launch or follow up on a Cloud Agent Run, and returns a Teams Adaptive Card payload.
 */
export async function verifyAndHandleTeamsWebhook(
  options: VerifyAndHandleTeamsOptions,
): Promise<TeamsWebhookResult> {
  const {
    factoryName,
    req,
    secretProvider,
    stateStore,
    runEngine,
    defaultWorker,
    sync = false,
  } = options;
  const secretName = options.secretName ?? "TEAMS_WEBHOOK_SECRET";

  let secret: string;
  try {
    const resolved = await secretProvider.resolve([secretName], {
      factoryName,
      purpose: "webhook",
    });
    secret = resolved[secretName]!;
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: `Missing Teams webhook secret '${secretName}': ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const sigCheck = verifyTeamsHmac(secret, req.headers, req.rawBody);
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.error };
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(req.rawBody)) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Expected JSON object for Teams webhook payload." };
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON Teams webhook payload." };
  }

  const messageId = typeof payload.id === "string" ? payload.id.trim() : undefined;
  if (messageId) {
    const isFresh = await stateStore.recordWebhookDelivery("teams", messageId);
    if (!isFresh) {
      return {
        ok: true,
        status: 200,
        duplicate: true,
        body: {
          type: "message",
          text: "Duplicate Teams message ignored.",
          ok: true,
          duplicate: true,
        },
      };
    }
  }

  const rawText = typeof payload.text === "string" ? payload.text : "";
  const cleaned = stripTeamsMentions(rawText);
  const parsed = parseSlashCommandArgs(cleaned);
  if (!parsed.prompt) {
    return {
      ok: false,
      status: 400,
      error: "Message text is required after stripping Teams bot mention.",
    };
  }

  const conversation = payload.conversation as { id?: string } | undefined;
  const channelData = payload.channelData as { channel?: { id?: string } } | undefined;
  const conversationId =
    conversation?.id?.trim() || channelData?.channel?.id?.trim() || messageId;

  if (!conversationId) {
    return {
      ok: false,
      status: 400,
      error: "Missing Teams conversation.id in webhook payload.",
    };
  }

  const from = payload.from as { name?: string; id?: string } | undefined;
  const author = from?.name?.trim() || from?.id?.trim() || "teams-user";
  const externalRef = `teams:${conversationId}`;

  const existingRuns = await stateStore.listRuns({ externalRef, limit: 10 });
  const existing = existingRuns.find((r) => r.status !== "paused_on_gate");

  let action: "created" | "followup";
  let run: RunRecord;

  if (existing) {
    const follow = await runEngine.submitFollowUp(
      existing.id,
      { content: parsed.prompt, author },
      { deferWake: sync },
    );
    action = "followup";
    run = sync ? await runEngine.executeRun(follow.run.id) : follow.run;
  } else {
    const created = await runEngine.enqueueRun(
      {
        prompt: parsed.prompt,
        worker: parsed.worker ?? defaultWorker,
        repo: toRunRepoSpec(parsed),
        triggerSource: "teams:webhook",
        externalRef,
        author,
      },
      { deferWake: sync },
    );
    action = "created";
    run = sync ? await runEngine.executeRun(created.run.id) : created.run;
  }

  return {
    ok: true,
    status: 200,
    action,
    runId: run.id,
    externalRef,
    body: buildTeamsRunResponseCard({ action, run, externalRef }),
  };
}
