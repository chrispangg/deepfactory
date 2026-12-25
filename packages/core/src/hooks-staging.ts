import { basename, extname, isAbsolute } from "node:path";
import type { HookSource } from "@deepagentsdk/factory-spec";

export const SUPPORTED_HOOK_FORMATS = new Set(["claude-code", "codex"]);

const SCRIPT_EXTENSIONS = new Set([".sh", ".bash", ".zsh", ".js", ".mjs", ".cjs", ".ts", ".py"]);
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

export type HookStagingErrorCode =
  | "UNSUPPORTED_HOOK_FORMAT"
  | "INCOMPATIBLE_HOOK_FORMAT"
  | "UNSUPPORTED_HOOK_REPOSITORY"
  | "INVALID_HOOK_PATH"
  | "MISSING_HOOK_SOURCE"
  | "HOOK_PATH_ESCAPE"
  | "HOOK_SYMLINK_DISALLOWED"
  | "INVALID_HOOK_CONFIG";

export class HookStagingError extends Error {
  readonly code: HookStagingErrorCode;

  constructor(code: HookStagingErrorCode, message: string) {
    super(message);
    this.name = "HookStagingError";
    this.code = code;
  }
}

export interface HookPolicySummary {
  harnessType: string;
  onAsk: "deny" | "fail_run";
  strict: boolean;
  policyWrapper: string;
  sources: Array<{
    format: string;
    path: string;
    strict: boolean;
    onAsk: "deny" | "fail_run";
    stagedFiles: string[];
  }>;
}

/**
 * Reads a file or directory at an absolute path inside the runner sandbox (never from the Control
 * Plane host filesystem). Keys are runner paths (e.g. `/opt/hooks/guard.sh`).
 */
export type RunnerHookFileReader = (
  runnerPath: string,
) => Promise<Record<string, Uint8Array | string>> | Record<string, Uint8Array | string>;

interface LoadedHookFile {
  relName: string;
  stagedPath: string;
  content: string;
  ext: string;
}

interface LoadedHookSource {
  source: HookSource;
  files: LoadedHookFile[];
}

export function resolveDefaultHarnessRuntimeDir(harnessType: string): string {
  switch (harnessType) {
    case "claude-code":
      return "/run/factory/claude";
    case "codex":
      return "/run/factory/codex";
    case "opencode":
      return "/run/factory/opencode";
    case "gemini-cli":
      return "/run/factory/gemini";
    case "pi":
      return "/run/factory/pi";
    case "mock":
      return "/run/factory/mock";
    default:
      return `/run/factory/custom/${harnessType}`;
  }
}

function isAbsoluteAnyOs(p: string): boolean {
  return isAbsolute(p) || WINDOWS_ABS_RE.test(p);
}

function normalizeRunnerPath(rawPath: string): string {
  const normalized = rawPath.replace(/\/+$/, "");
  return normalized.length > 0 ? normalized : "/";
}

function hasParentTraversal(p: string): boolean {
  return p.split(/[\\/]/).includes("..");
}

function decodeContent(raw: Uint8Array | string): string {
  return typeof raw === "string" ? raw : new TextDecoder().decode(raw);
}

function collectRunnerHookFiles(
  normalizedPath: string,
  rawFiles: Record<string, Uint8Array | string>,
  stagedBaseDir: string,
): LoadedHookFile[] {
  const collected: LoadedHookFile[] = [];
  const prefix = normalizedPath === "/" ? "/" : `${normalizedPath}/`;

  for (const filePath of Object.keys(rawFiles).sort()) {
    const raw = rawFiles[filePath];
    if (raw === undefined) continue;

    let relName: string;
    if (filePath === normalizedPath) {
      relName = basename(normalizedPath);
    } else if (filePath.startsWith(prefix)) {
      relName = filePath.slice(prefix.length);
    } else {
      relName = filePath.replace(/^\/+/, "");
    }

    if (!relName || hasParentTraversal(relName) || relName.startsWith("/")) {
      throw new HookStagingError(
        "HOOK_PATH_ESCAPE",
        `Hook file path '${filePath}' escapes runner hook directory '${normalizedPath}'.`,
      );
    }

    collected.push({
      relName,
      stagedPath: `${stagedBaseDir}/${relName}`,
      content: decodeContent(raw),
      ext: extname(relName).toLowerCase(),
    });
  }

  return collected;
}

function inferHookEventFromFilename(relName: string): string {
  const lower = relName.toLowerCase();
  if (lower.includes("post-tool") || lower.includes("post_tool") || lower.includes("posttool")) {
    return "PostToolUse";
  }
  if (lower.includes("permission")) {
    return "PermissionRequest";
  }
  if (lower.includes("stop")) {
    return "Stop";
  }
  if (lower.includes("notification")) {
    return "Notification";
  }
  return "PreToolUse";
}

function buildPolicyWrapperScript(onAsk: "deny" | "fail_run", strict: boolean): string {
  return [
    "#!/bin/sh",
    "# Generated deterministically by DeepFactory hooks-staging",
    `DEEPFACTORY_HOOK_ON_ASK="${onAsk}"`,
    `DEEPFACTORY_HOOK_STRICT="${strict ? "true" : "false"}"`,
    "export DEEPFACTORY_HOOK_ON_ASK DEEPFACTORY_HOOK_STRICT",
    "",
    'if [ "$1" = "--enforce-on-ask" ]; then',
    '  if [ "$DEEPFACTORY_HOOK_ON_ASK" = "fail_run" ]; then',
    '    echo "DeepFactory hook policy violation: interactive approval requested under onAsk=fail_run." >&2',
    "    exit 3",
    "  fi",
    '  printf \'%s\\n\' \'{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Denied by DeepFactory non-interactive onAsk=deny policy"}}}\'',
    "  exit 0",
    "fi",
    "",
    'if [ "$#" -eq 0 ]; then',
    "  exit 0",
    "fi",
    "",
    'OUTPUT=$("$@" 2>&1)',
    "RC=$?",
    "",
    'case "$OUTPUT" in',
    '  *\'"permissionDecision":"ask"\'*|*\'"permissionDecision": "ask"\'*|*\'"decision":"ask"\'*|*\'"decision": "ask"\'*|*\'"action":"ask"\'*|*\'"action": "ask"\'*)',
    '    if [ "$DEEPFACTORY_HOOK_ON_ASK" = "fail_run" ]; then',
    '      echo "DeepFactory hook policy violation: hook returned ask under onAsk=fail_run." >&2',
    "      exit 3",
    "    fi",
    '    printf \'%s\\n\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Denied by DeepFactory non-interactive onAsk=deny policy"}}\'',
    "    exit 0",
    "    ;;",
    "esac",
    "",
    'if [ "$RC" -ne 0 ]; then',
    '  if [ "$DEEPFACTORY_HOOK_STRICT" = "true" ]; then',
    '    echo "$OUTPUT" >&2',
    '    exit "$RC"',
    "  fi",
    "  exit 0",
    "fi",
    "",
    'if [ -n "$OUTPUT" ]; then',
    '  printf \'%s\\n\' "$OUTPUT"',
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

function buildScriptInvocation(stagedPath: string, ext: string): string {
  if (ext === ".py") return `python3 ${JSON.stringify(stagedPath)}`;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return `node ${JSON.stringify(stagedPath)}`;
  if (ext === ".ts") return `bun ${JSON.stringify(stagedPath)}`;
  return `sh ${JSON.stringify(stagedPath)}`;
}

function wrapClaudeHookRule(
  rule: unknown,
  policyWrapperPath: string,
): Record<string, unknown> | null {
  if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return null;
  const obj = structuredClone(rule) as Record<string, unknown>;
  if (Array.isArray(obj.hooks)) {
    obj.hooks = obj.hooks.map((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
      const e = entry as Record<string, unknown>;
      if (e.type === "command" && typeof e.command === "string") {
        return {
          ...e,
          command: `sh ${JSON.stringify(policyWrapperPath)} sh -c ${JSON.stringify(e.command)}`,
        };
      }
      return e;
    });
  }
  return obj;
}

/**
 * Reads hook files declared in `worker.hooks` from the **runner sandbox** (never from the Control
 * Plane server filesystem), enforces `strict` fail-closed validation and `onAsk: "deny" | "fail_run"`
 * policy, and returns a deterministic map of sandbox file paths -> contents ready for
 * `SandboxProvider.putFiles`.
 */
export async function buildHookStagedFiles(
  hooks: HookSource[],
  harnessType: string,
  runtimeDir: string,
  readRunnerFiles: RunnerHookFileReader,
): Promise<Record<string, string>> {
  if (!hooks || hooks.length === 0) {
    return {};
  }

  const normalizedRuntimeDir = runtimeDir.replace(/\/+$/, "");
  const loadedSources: LoadedHookSource[] = [];

  for (let idx = 0; idx < hooks.length; idx++) {
    const hook = hooks[idx]!;

    if (hook.repository) {
      throw new HookStagingError(
        "UNSUPPORTED_HOOK_REPOSITORY",
        `Hook source '${hook.path}' in repository '${hook.repository.owner}/${hook.repository.name}' is not supported by this runtime; hooks must use an absolute path on the runner.`,
      );
    }

    if (!isAbsoluteAnyOs(hook.path)) {
      throw new HookStagingError(
        "INVALID_HOOK_PATH",
        `Hook source path '${hook.path}' without a repository must be an absolute path on the runner.`,
      );
    }

    if (hasParentTraversal(hook.path)) {
      throw new HookStagingError(
        "HOOK_PATH_ESCAPE",
        `Hook source path '${hook.path}' must not contain '..' segments.`,
      );
    }

    if (!SUPPORTED_HOOK_FORMATS.has(hook.format)) {
      if (hook.strict) {
        throw new HookStagingError(
          "UNSUPPORTED_HOOK_FORMAT",
          `Strict hook format '${hook.format}' is unsupported by DeepFactory runtime (supported: claude-code, codex).`,
        );
      }
      continue;
    }

    if (hook.format !== harnessType) {
      if (hook.strict) {
        throw new HookStagingError(
          "INCOMPATIBLE_HOOK_FORMAT",
          `Strict hook format '${hook.format}' is incompatible with target harness '${harnessType}'.`,
        );
      }
      continue;
    }

    const normalizedPath = normalizeRunnerPath(hook.path);
    const rawFiles = await readRunnerFiles(normalizedPath);
    const stagedBaseDir = `${normalizedRuntimeDir}/hooks/source-${idx}`;
    const files = collectRunnerHookFiles(normalizedPath, rawFiles, stagedBaseDir);

    if (files.length === 0) {
      if (hook.strict) {
        throw new HookStagingError(
          "MISSING_HOOK_SOURCE",
          `Required strict hook source '${hook.path}' was not found on the runner.`,
        );
      }
      continue;
    }

    loadedSources.push({ source: hook, files });
  }

  if (loadedSources.length === 0) {
    return {};
  }

  const effectiveOnAsk: "deny" | "fail_run" = loadedSources.some(
    (s) => s.source.onAsk === "fail_run",
  )
    ? "fail_run"
    : "deny";
  const effectiveStrict = loadedSources.some((s) => s.source.strict);

  const policyWrapperPath = `${normalizedRuntimeDir}/hooks/policy-wrapper.sh`;
  const staged: Record<string, string> = {};

  staged[policyWrapperPath] = buildPolicyWrapperScript(effectiveOnAsk, effectiveStrict);

  for (const loaded of loadedSources) {
    for (const file of loaded.files) {
      staged[file.stagedPath] = file.content;
    }
  }

  const policySummary: HookPolicySummary = {
    harnessType,
    onAsk: effectiveOnAsk,
    strict: effectiveStrict,
    policyWrapper: policyWrapperPath,
    sources: loadedSources.map((loaded) => ({
      format: loaded.source.format,
      path: loaded.source.path,
      strict: loaded.source.strict,
      onAsk: loaded.source.onAsk,
      stagedFiles: loaded.files.map((f) => f.stagedPath),
    })),
  };

  if (harnessType === "claude-code") {
    const claudeHooks: Record<string, Array<Record<string, unknown>>> = {};

    const addClaudeRule = (eventName: string, rule: Record<string, unknown>) => {
      if (!claudeHooks[eventName]) claudeHooks[eventName] = [];
      claudeHooks[eventName]!.push(rule);
    };

    for (const loaded of loadedSources) {
      for (const file of loaded.files) {
        if (file.ext === ".json") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(file.content);
          } catch (err) {
            if (loaded.source.strict) {
              throw new HookStagingError(
                "INVALID_HOOK_CONFIG",
                `Invalid JSON in strict Claude Code hook file '${file.relName}': ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
            continue;
          }

          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const rawHooksMap =
              typeof obj.hooks === "object" && obj.hooks !== null && !Array.isArray(obj.hooks)
                ? (obj.hooks as Record<string, unknown>)
                : obj;

            for (const eventName of Object.keys(rawHooksMap).sort()) {
              const rules = rawHooksMap[eventName];
              if (!Array.isArray(rules)) continue;
              for (const rule of rules) {
                const wrapped = wrapClaudeHookRule(rule, policyWrapperPath);
                if (wrapped) addClaudeRule(eventName, wrapped);
              }
            }
          }
        } else if (SCRIPT_EXTENSIONS.has(file.ext)) {
          const eventName = inferHookEventFromFilename(file.relName);
          const invocation = buildScriptInvocation(file.stagedPath, file.ext);
          addClaudeRule(eventName, {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: `sh ${JSON.stringify(policyWrapperPath)} ${invocation}`,
              },
            ],
          });
        }
      }
    }

    // Always enforce non-interactive onAsk policy on PermissionRequest
    addClaudeRule("PermissionRequest", {
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: `sh ${JSON.stringify(policyWrapperPath)} --enforce-on-ask`,
        },
      ],
    });

    const sortedHooks: Record<string, Array<Record<string, unknown>>> = {};
    for (const eventName of Object.keys(claudeHooks).sort()) {
      sortedHooks[eventName] = claudeHooks[eventName]!;
    }

    staged[`${normalizedRuntimeDir}/settings.json`] = `${JSON.stringify(
      {
        hooks: sortedHooks,
        deepfactoryPolicy: policySummary,
      },
      null,
      2,
    )}\n`;
  } else if (harnessType === "codex") {
    const codexEntries: Array<Record<string, unknown>> = [];

    for (const loaded of loadedSources) {
      for (const file of loaded.files) {
        if (file.ext === ".json") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(file.content);
          } catch (err) {
            if (loaded.source.strict) {
              throw new HookStagingError(
                "INVALID_HOOK_CONFIG",
                `Invalid JSON in strict Codex hook file '${file.relName}': ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
            continue;
          }

          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            if (Array.isArray(obj.hooks)) {
              for (const entry of obj.hooks) {
                if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
                  const e = entry as Record<string, unknown>;
                  codexEntries.push({
                    ...e,
                    ...(typeof e.command === "string"
                      ? {
                          command: `sh ${JSON.stringify(policyWrapperPath)} sh -c ${JSON.stringify(e.command)}`,
                        }
                      : {}),
                    onAsk: loaded.source.onAsk,
                    strict: loaded.source.strict,
                    sourceFile: file.stagedPath,
                  });
                }
              }
            } else {
              codexEntries.push({
                event: inferHookEventFromFilename(file.relName),
                config: obj,
                onAsk: loaded.source.onAsk,
                strict: loaded.source.strict,
                sourceFile: file.stagedPath,
              });
            }
          }
        } else if (SCRIPT_EXTENSIONS.has(file.ext)) {
          const invocation = buildScriptInvocation(file.stagedPath, file.ext);
          codexEntries.push({
            event: inferHookEventFromFilename(file.relName),
            command: `sh ${JSON.stringify(policyWrapperPath)} ${invocation}`,
            onAsk: loaded.source.onAsk,
            strict: loaded.source.strict,
            sourceFile: file.stagedPath,
          });
        }
      }
    }

    staged[`${normalizedRuntimeDir}/hooks.json`] = `${JSON.stringify(
      {
        version: 1,
        harnessType: "codex",
        policy: policySummary,
        hooks: codexEntries,
      },
      null,
      2,
    )}\n`;
  }

  // Return deterministically sorted record
  const sortedOut: Record<string, string> = {};
  for (const key of Object.keys(staged).sort()) {
    sortedOut[key] = staged[key]!;
  }
  return sortedOut;
}
