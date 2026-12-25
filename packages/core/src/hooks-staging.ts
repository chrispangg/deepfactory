import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { HookSource } from "@specfoundry/spec";

export const SUPPORTED_HOOK_FORMATS = new Set(["claude-code", "codex"]);

const SCRIPT_EXTENSIONS = new Set([".sh", ".bash", ".zsh", ".js", ".mjs", ".cjs", ".ts", ".py"]);
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

export type HookStagingErrorCode =
  | "UNSUPPORTED_HOOK_FORMAT"
  | "INCOMPATIBLE_HOOK_FORMAT"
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

function resolveHookSourcePath(
  hook: HookSource,
  factoryRoot: string | undefined,
): string | null {
  if (isAbsoluteAnyOs(hook.path)) {
    const absPath = resolve(hook.path);
    let stat;
    try {
      stat = lstatSync(absPath);
    } catch {
      if (hook.strict) {
        throw new HookStagingError(
          "MISSING_HOOK_SOURCE",
          `Required strict hook source '${hook.path}' does not exist.`,
        );
      }
      return null;
    }
    if (stat.isSymbolicLink()) {
      throw new HookStagingError(
        "HOOK_SYMLINK_DISALLOWED",
        `Hook source '${hook.path}' is a symlink, which is disallowed.`,
      );
    }
    return absPath;
  }

  if (!factoryRoot) {
    if (hook.strict) {
      throw new HookStagingError(
        "MISSING_HOOK_SOURCE",
        `Required strict relative hook source '${hook.path}' cannot be resolved without factoryRoot.`,
      );
    }
    return null;
  }

  const resolvedRoot = resolve(factoryRoot);
  const absPath = resolve(resolvedRoot, hook.path);
  const rel = relative(resolvedRoot, absPath);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new HookStagingError(
      "HOOK_PATH_ESCAPE",
      `Hook source path '${hook.path}' escapes factory root '${resolvedRoot}'.`,
    );
  }

  // Walk segments from factoryRoot to absPath to reject symlinks and check existence
  const segments = rel.split(/[\\/]/).filter((s) => s.length > 0);
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      if (hook.strict) {
        throw new HookStagingError(
          "MISSING_HOOK_SOURCE",
          `Required strict hook source '${hook.path}' was not found under '${resolvedRoot}'.`,
        );
      }
      return null;
    }
    if (stat.isSymbolicLink()) {
      throw new HookStagingError(
        "HOOK_SYMLINK_DISALLOWED",
        `Hook source '${hook.path}' traverses a symlink, which is disallowed.`,
      );
    }
  }

  // Defense-in-depth realpath containment
  const realRoot = realpathSync(resolvedRoot);
  const realTarget = realpathSync(absPath);
  const realRel = relative(realRoot, realTarget);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new HookStagingError(
      "HOOK_PATH_ESCAPE",
      `Hook source '${hook.path}' resolves outside factory root.`,
    );
  }

  return absPath;
}

function collectHookFiles(
  absPath: string,
  stagedBaseDir: string,
  strict: boolean,
): LoadedHookFile[] {
  const stat = lstatSync(absPath);
  if (stat.isFile()) {
    const name = basename(absPath);
    return [
      {
        relName: name,
        stagedPath: `${stagedBaseDir}/${name}`,
        content: readFileSync(absPath, "utf8"),
        ext: extname(name).toLowerCase(),
      },
    ];
  }

  if (!stat.isDirectory()) {
    if (strict) {
      throw new HookStagingError(
        "MISSING_HOOK_SOURCE",
        `Strict hook source '${absPath}' is neither a file nor a directory.`,
      );
    }
    return [];
  }

  const collected: LoadedHookFile[] = [];

  function walk(dirAbs: string, relPrefix: string): void {
    const entries = readdirSync(dirAbs).sort();
    for (const entryName of entries) {
      const childAbs = join(dirAbs, entryName);
      const childRel = relPrefix ? `${relPrefix}/${entryName}` : entryName;
      const childStat = lstatSync(childAbs);
      if (childStat.isSymbolicLink()) {
        throw new HookStagingError(
          "HOOK_SYMLINK_DISALLOWED",
          `Hook directory contains disallowed symlink '${childRel}'.`,
        );
      }
      if (childStat.isDirectory()) {
        walk(childAbs, childRel);
      } else if (childStat.isFile()) {
        collected.push({
          relName: childRel,
          stagedPath: `${stagedBaseDir}/${childRel}`,
          content: readFileSync(childAbs, "utf8"),
          ext: extname(entryName).toLowerCase(),
        });
      }
    }
  }

  walk(absPath, "");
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
    "# Generated deterministically by SpecFoundry hooks-staging",
    `SPECFOUNDRY_HOOK_ON_ASK="${onAsk}"`,
    `SPECFOUNDRY_HOOK_STRICT="${strict ? "true" : "false"}"`,
    "export SPECFOUNDRY_HOOK_ON_ASK SPECFOUNDRY_HOOK_STRICT",
    "",
    'if [ "$1" = "--enforce-on-ask" ]; then',
    '  if [ "$SPECFOUNDRY_HOOK_ON_ASK" = "fail_run" ]; then',
    '    echo "SpecFoundry hook policy violation: interactive approval requested under onAsk=fail_run." >&2',
    "    exit 3",
    "  fi",
    '  printf \'%s\\n\' \'{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Denied by SpecFoundry non-interactive onAsk=deny policy"}}}\'',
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
    '    if [ "$SPECFOUNDRY_HOOK_ON_ASK" = "fail_run" ]; then',
    '      echo "SpecFoundry hook policy violation: hook returned ask under onAsk=fail_run." >&2',
    "      exit 3",
    "    fi",
    '    printf \'%s\\n\' \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Denied by SpecFoundry non-interactive onAsk=deny policy"}}\'',
    "    exit 0",
    "    ;;",
    "esac",
    "",
    'if [ "$RC" -ne 0 ]; then',
    '  if [ "$SPECFOUNDRY_HOOK_STRICT" = "true" ]; then',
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
 * Reads hook files declared in `worker.hooks`, enforces `strict` fail-closed
 * validation and `onAsk: "deny" | "fail_run"` policy, and returns a deterministic
 * map of sandbox file paths -> contents ready for `SandboxProvider.putFiles`.
 */
export function buildHookStagedFiles(
  hooks: HookSource[],
  harnessType: string,
  runtimeDir: string,
  factoryRoot?: string,
): Record<string, string> {
  if (!hooks || hooks.length === 0) {
    return {};
  }

  const normalizedRuntimeDir = runtimeDir.replace(/\/+$/, "");
  const loadedSources: LoadedHookSource[] = [];

  for (let idx = 0; idx < hooks.length; idx++) {
    const hook = hooks[idx]!;

    if (!SUPPORTED_HOOK_FORMATS.has(hook.format)) {
      if (hook.strict) {
        throw new HookStagingError(
          "UNSUPPORTED_HOOK_FORMAT",
          `Strict hook format '${hook.format}' is unsupported by SpecFoundry runtime (supported: claude-code, codex).`,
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

    const resolvedPath = resolveHookSourcePath(hook, factoryRoot);
    if (!resolvedPath) {
      continue;
    }

    const stagedBaseDir = `${normalizedRuntimeDir}/hooks/source-${idx}`;
    const files = collectHookFiles(resolvedPath, stagedBaseDir, hook.strict);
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
        specfoundryPolicy: policySummary,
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
