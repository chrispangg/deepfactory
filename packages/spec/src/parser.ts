import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { LineCounter, parseDocument } from "yaml";
import type { Diagnostic } from "./types.ts";

export interface ParsedYamlResult {
  data?: Record<string, unknown>;
  diagnostics: Diagnostic[];
}

export interface ParsedFrontmatterResult {
  data?: Record<string, unknown>;
  body: string;
  frontmatterLineOffset: number;
  diagnostics: Diagnostic[];
}

export function normalizeLineEndings(input: string): string {
  return input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function parseYamlMapping(
  rawText: string,
  file: string,
  lineOffset = 0,
): ParsedYamlResult {
  const diagnostics: Diagnostic[] = [];
  const text = normalizeLineEndings(rawText);
  const lineCounter = new LineCounter();

  if (text.trim().length === 0) {
    return { data: {}, diagnostics };
  }

  const doc = parseDocument(text, {
    uniqueKeys: true,
    lineCounter,
    strict: true,
  });

  for (const err of doc.errors) {
    const pos = err.pos ? lineCounter.linePos(err.pos[0]) : undefined;
    diagnostics.push({
      severity: "error",
      code: "YAML_PARSE_ERROR",
      message: err.message,
      file,
      line: pos ? pos.line + lineOffset : undefined,
      column: pos ? pos.col : undefined,
    });
  }

  for (const warn of doc.warnings) {
    const pos = warn.pos ? lineCounter.linePos(warn.pos[0]) : undefined;
    diagnostics.push({
      severity: "warning",
      code: "YAML_PARSE_WARNING",
      message: warn.message,
      file,
      line: pos ? pos.line + lineOffset : undefined,
      column: pos ? pos.col : undefined,
    });
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return { diagnostics };
  }

  const value = doc.toJS();
  if (value === null || value === undefined) {
    return { data: {}, diagnostics };
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    diagnostics.push({
      severity: "error",
      code: "YAML_ROOT_NOT_MAPPING",
      message: "Expected a YAML mapping object at the root of the document.",
      file,
      line: 1 + lineOffset,
      column: 1,
    });
    return { diagnostics };
  }

  return { data: value as Record<string, unknown>, diagnostics };
}

export function parseFrontmatterMarkdown(
  rawText: string,
  file: string,
): ParsedFrontmatterResult {
  const text = normalizeLineEndings(rawText);
  const lines = text.split("\n");

  if (lines[0] !== "---") {
    return {
      body: "",
      frontmatterLineOffset: 0,
      diagnostics: [
        {
          severity: "error",
          code: "FRONTMATTER_MISSING_OPENING_FENCE",
          message: "Markdown resource file must begin with an opening '---' YAML frontmatter fence.",
          file,
          line: 1,
          column: 1,
        },
      ],
    };
  }

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      body: "",
      frontmatterLineOffset: 1,
      diagnostics: [
        {
          severity: "error",
          code: "FRONTMATTER_MISSING_CLOSING_FENCE",
          message: "YAML frontmatter block is missing a matching closing '---' fence.",
          file,
          line: 1,
          column: 1,
        },
      ],
    };
  }

  const frontmatterText = lines.slice(1, closingIndex).join("\n");
  const body = lines.slice(closingIndex + 1).join("\n");
  const parsed = parseYamlMapping(frontmatterText, file, 1);

  return {
    data: parsed.data,
    body,
    frontmatterLineOffset: 1,
    diagnostics: parsed.diagnostics,
  };
}

export function readFileNoSymlink(
  rootDir: string,
  absPath: string,
  diagnostics: Diagnostic[],
): string | null {
  const relPath = relative(rootDir, absPath).replace(/\\/g, "/");
  try {
    const stat = lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      diagnostics.push({
        severity: "error",
        code: "SYMLINK_DISALLOWED",
        message: "Symlinks are not permitted inside an Open Factory Spec tree.",
        file: relPath,
      });
      return null;
    }
    if (!stat.isFile()) {
      return null;
    }
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

export function listDirectoryEntriesNoSymlink(
  rootDir: string,
  absDir: string,
  diagnostics: Diagnostic[],
): Array<{ name: string; absPath: string; relPath: string; isDirectory: boolean; isFile: boolean }> {
  let stat;
  try {
    stat = lstatSync(absDir);
  } catch {
    return [];
  }

  const relDir = relative(rootDir, absDir).replace(/\\/g, "/") || ".";
  if (stat.isSymbolicLink()) {
    diagnostics.push({
      severity: "error",
      code: "SYMLINK_DISALLOWED",
      message: "Symlinks are not permitted inside an Open Factory Spec tree.",
      file: relDir,
    });
    return [];
  }

  if (!stat.isDirectory()) {
    return [];
  }

  const entries = readdirSync(absDir).sort();
  const result: Array<{
    name: string;
    absPath: string;
    relPath: string;
    isDirectory: boolean;
    isFile: boolean;
  }> = [];

  for (const name of entries) {
    const absPath = join(absDir, name);
    const relPath = relative(rootDir, absPath).replace(/\\/g, "/");
    const entryStat = lstatSync(absPath);
    if (entryStat.isSymbolicLink()) {
      diagnostics.push({
        severity: "error",
        code: "SYMLINK_DISALLOWED",
        message: "Symlinks are not permitted inside an Open Factory Spec tree.",
        file: relPath,
      });
      continue;
    }
    result.push({
      name,
      absPath,
      relPath,
      isDirectory: entryStat.isDirectory(),
      isFile: entryStat.isFile(),
    });
  }

  return result;
}
